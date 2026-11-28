package com.eftv.android.data

import android.content.Context
import android.util.LruCache
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import timber.log.Timber
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.text.Normalizer
import java.util.Locale
import kotlin.math.min
import kotlin.math.roundToInt

/** Tipo usado na busca de metadados. */
enum class TitleKind { MOVIE, SERIES }

/** Sinopse, ano, elenco, generos, direcao e duracao de um filme ou serie. */
data class TitleMetadata(
    val titulo: String = "",
    val sinopse: String = "",
    val ano: Int = 0,
    val elenco: List<String> = emptyList(),
    val generos: List<String> = emptyList(),
    val diretor: String = "",
    val duracaoMinutos: Int = 0,
    val nota: String = "",
    val fonte: String = "",
)

/**
 * Busca metadados em fontes publicas e gratuitas (Wikidata, Wikipedia e
 * TVMaze), sem chave de API.
 *
 * A playlist manda primeiro: quando o provedor ja traz sinopse/ano/elenco nos
 * atributos do #EXTINF, esses valores tem prioridade e a rede so completa o
 * que faltar. O resultado fica em cache por 30 dias no SharedPreferences.
 */
class TitleMetadataRepository private constructor(context: Context) {

    private val prefs = context.applicationContext
        .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val memory = LruCache<String, TitleMetadata>(MAX_MEMORY)

    /** Metadados de um canal/episodio, priorizando o que veio da playlist. */
    suspend fun buscar(channel: Channel): TitleMetadata {
        val kind = if (channel.kind == ChannelKind.SERIES) TitleKind.SERIES else TitleKind.MOVIE
        val titulo = if (kind == TitleKind.SERIES) {
            channel.seriesTitle.ifBlank { channel.name }
        } else {
            channel.name
        }
        return buscar(titulo, kind, fromChannel(channel))
    }

    suspend fun buscar(
        titulo: String,
        kind: TitleKind,
        local: TitleMetadata = TitleMetadata(titulo = titulo),
    ): TitleMetadata = withContext(Dispatchers.IO) {
        val (limpo, anoDoTitulo) = limparTitulo(titulo)
        val base = if (local.ano > 0 || anoDoTitulo <= 0) {
            local
        } else {
            local.copy(ano = anoDoTitulo)
        }
        if (limpo.length < 2) return@withContext base

        val chave = kind.name.lowercase(Locale.ROOT) + ":" + normalizar(limpo)
        memory.get(chave)?.let { return@withContext mesclar(base, it) }

        lerCache(chave)?.let {
            memory.put(chave, it)
            return@withContext mesclar(base, it)
        }

        val online = runCatching { buscarOnline(limpo, kind) }
            .onFailure { Timber.w(it, "Falha ao buscar metadados de %s", limpo) }
            .getOrNull()
        if (online != null && (online.sinopse.isNotBlank() || online.ano > 0 ||
                online.elenco.isNotEmpty() || online.generos.isNotEmpty())
        ) {
            memory.put(chave, online)
            gravarCache(chave, online)
        }
        mesclar(base, online)
    }

    // ------------------------------------------------------------------
    // Fontes online
    // ------------------------------------------------------------------

    private fun buscarOnline(titulo: String, kind: TitleKind): TitleMetadata? {
        var resultado = runCatching { buscarWikidata(titulo, kind) }.getOrNull()
        if (resultado == null && kind == TitleKind.SERIES) {
            resultado = runCatching { buscarTvmaze(titulo) }.getOrNull()
        }
        if (resultado == null) {
            resultado = runCatching { buscarWikipedia(titulo, kind) }.getOrNull()
        }
        return resultado
    }

    private fun buscarWikidata(titulo: String, kind: TitleKind): TitleMetadata? {
        val busca = buscarJson(
            "https://www.wikidata.org/w/api.php?action=wbsearchentities" +
                "&search=" + encode(titulo) +
                "&language=pt&uselang=pt&type=item&limit=8&format=json",
        )
        val candidatos = busca.optJSONArray("search") ?: return null
        if (candidatos.length() == 0) return null

        val ids = ArrayList<String>(6)
        val daBusca = HashMap<String, Pair<String, String>>()
        for (i in 0 until min(candidatos.length(), 6)) {
            val candidato = candidatos.optJSONObject(i) ?: continue
            val id = candidato.optString("id")
            if (id.isBlank()) continue
            ids.add(id)
            daBusca[id] = candidato.optString("label") to candidato.optString("description")
        }
        if (ids.isEmpty()) return null

        val dados = buscarJson(
            "https://www.wikidata.org/w/api.php?action=wbgetentities" +
                "&ids=" + encode(ids.joinToString("|")) +
                "&props=claims|labels|descriptions|sitelinks|aliases" +
                "&languages=pt|en&sitefilter=ptwiki|enwiki&format=json",
        )
        val entidades = dados.optJSONObject("entities") ?: return null
        val aceitos = if (kind == TitleKind.SERIES) TIPOS_SERIE else TIPOS_FILME
        val termo = if (kind == TitleKind.SERIES) {
            Regex("""s[ée]rie|serie|television series|miniss[ée]rie""", RegexOption.IGNORE_CASE)
        } else {
            Regex("""filme|movie|film|longa""", RegexOption.IGNORE_CASE)
        }

        var melhor: Melhor? = null
        ids.forEach { id ->
            val entidade = entidades.optJSONObject(id) ?: return@forEach
            val info = daBusca[id]
            val rotulo = rotulo(entidade).ifBlank { info?.first.orEmpty() }
            val descricao = descricao(entidade).ifBlank { info?.second.orEmpty() }
            val aliases = aliases(entidade)
            val p31 = claimIds(entidade, "P31")
            val tipoOk = p31.any { aceitos.contains(it) }
            val descricaoOk = termo.containsMatchIn(descricao)
            if (!tipoOk && !descricaoOk) return@forEach

            var nota = pontuar(titulo, rotulo)
            aliases.forEach { alias -> nota = maxOf(nota, pontuar(titulo, alias) - 2) }
            if (descricaoOk) nota += 12
            if (tipoOk) nota += 20
            val atual = melhor
            if (atual == null || nota > atual.nota) {
                melhor = Melhor(id, entidade, rotulo, descricao, nota)
            }
        }

        val escolhido = melhor?.takeIf { it.nota >= 48 } ?: return null
        val entidade = escolhido.entidade
        val elencoIds = claimIds(entidade, "P161").take(MAX_ELENCO)
        val generoIds = claimIds(entidade, "P136").take(4)
        val diretorIds = claimIds(entidade, "P57").take(2)
        val rotulos = buscarRotulos(elencoIds + generoIds + diretorIds)
        val sinopse = buscarSinopse(entidade.optJSONObject("sitelinks"))

        return TitleMetadata(
            titulo = escolhido.rotulo.ifBlank { titulo },
            sinopse = sinopse,
            ano = anoDaEntidade(entidade),
            elenco = elencoIds.mapNotNull { rotulos[it] },
            generos = generoIds.mapNotNull { rotulos[it] },
            diretor = diretorIds.mapNotNull { rotulos[it] }.joinToString(", "),
            duracaoMinutos = duracaoDaEntidade(entidade),
            fonte = if (sinopse.isNotBlank()) "Wikidata · Wikipédia" else "Wikidata",
        )
    }

    private fun buscarTvmaze(titulo: String): TitleMetadata? {
        val lista = buscarJsonArray(
            "https://api.tvmaze.com/search/shows?q=" + encode(titulo),
        )
        if (lista.length() == 0) return null

        var melhor: Pair<Int, JSONObject>? = null
        for (i in 0 until lista.length()) {
            val show = lista.optJSONObject(i)?.optJSONObject("show") ?: continue
            val nome = show.optString("name")
            if (nome.isBlank()) continue
            val nota = pontuar(titulo, nome)
            val atual = melhor
            if (atual == null || nota > atual.first) melhor = nota to show
        }
        val escolhido = melhor?.takeIf { it.first >= 55 } ?: return null
        var show = escolhido.second
        val id = show.optInt("id")
        runCatching {
            show = buscarJson("https://api.tvmaze.com/shows/$id?embed[]=cast")
        }

        val elenco = ArrayList<String>()
        show.optJSONObject("_embedded")
            ?.optJSONArray("cast")
            ?.let { cast ->
                for (i in 0 until min(cast.length(), MAX_ELENCO)) {
                    val nome = cast.optJSONObject(i)
                        ?.optJSONObject("person")
                        ?.optString("name")
                        .orEmpty()
                    if (nome.isNotBlank()) elenco.add(nome)
                }
            }
        val generos = ArrayList<String>()
        show.optJSONArray("genres")?.let { array ->
            for (i in 0 until min(array.length(), 4)) {
                val genero = array.optString(i)
                if (genero.isNotBlank()) generos.add(genero)
            }
        }
        val ano = Regex("""^(\d{4})""").find(show.optString("premiered"))
            ?.groupValues?.get(1)?.toIntOrNull() ?: 0
        val duracao = show.optInt("averageRuntime").takeIf { it > 0 }
            ?: show.optInt("runtime")
        val nota = show.optJSONObject("rating")?.optDouble("average", 0.0) ?: 0.0

        return TitleMetadata(
            titulo = show.optString("name").ifBlank { escolhido.second.optString("name") },
            sinopse = limitarSinopse(show.optString("summary")),
            ano = ano,
            elenco = elenco,
            generos = generos,
            duracaoMinutos = duracao,
            nota = if (nota > 0) String.format(Locale.ROOT, "%.1f", nota) else "",
            fonte = "TVMaze",
        )
    }

    private fun buscarWikipedia(titulo: String, kind: TitleKind): TitleMetadata? {
        val termo = if (kind == TitleKind.SERIES) "$titulo série" else "$titulo filme"
        val dados = buscarJson(
            "https://pt.wikipedia.org/w/api.php?action=query&generator=search" +
                "&gsrsearch=" + encode(termo) +
                "&gsrlimit=6&prop=extracts&exintro=1&explaintext=1&format=json",
        )
        val paginas = dados.optJSONObject("query")?.optJSONObject("pages") ?: return null
        val chaves = paginas.keys()
        var melhor: Triple<Int, String, String>? = null
        while (chaves.hasNext()) {
            val pagina = paginas.optJSONObject(chaves.next()) ?: continue
            val tituloPagina = pagina.optString("title")
                .replace(Regex("""\s*\([^)]*\)\s*$"""), "")
            val nota = pontuar(titulo, tituloPagina)
            val extract = pagina.optString("extract")
            val pareceTipo = if (kind == TitleKind.SERIES) {
                Regex("""s[ée]rie|serie|telenovela|miniss[ée]rie""", RegexOption.IGNORE_CASE)
                    .containsMatchIn(extract)
            } else {
                Regex("""filme|longa-metragem|longa metragem|document[aá]rio""", RegexOption.IGNORE_CASE)
                    .containsMatchIn(extract)
            }
            if (!pareceTipo) continue
            val atual = melhor
            if (atual == null || nota > atual.first) {
                melhor = Triple(nota, pagina.optString("title"), extract)
            }
        }
        val escolhido = melhor?.takeIf { it.first >= 45 } ?: return null
        val extract = escolhido.third
        val ano = Regex("""\b((?:19|20)\d{2})\b""").find(extract)
            ?.groupValues?.get(1)?.toIntOrNull() ?: 0
        return TitleMetadata(
            titulo = escolhido.second.ifBlank { titulo },
            sinopse = limitarSinopse(extract),
            ano = ano,
            fonte = "Wikipédia",
        )
    }

    private fun buscarRotulos(ids: List<String>): Map<String, String> {
        val unicos = ids.filter { it.isNotBlank() }.distinct().take(24)
        if (unicos.isEmpty()) return emptyMap()
        val dados = buscarJson(
            "https://www.wikidata.org/w/api.php?action=wbgetentities" +
                "&ids=" + encode(unicos.joinToString("|")) +
                "&props=labels&languages=pt|en&format=json",
        )
        val entidades = dados.optJSONObject("entities") ?: return emptyMap()
        val mapa = HashMap<String, String>(unicos.size)
        unicos.forEach { id ->
            val valor = rotulo(entidades.optJSONObject(id))
            if (valor.isNotBlank()) mapa[id] = valor
        }
        return mapa
    }

    private fun buscarSinopse(sitelinks: JSONObject?): String {
        if (sitelinks == null) return ""
        val alvos = ArrayList<Pair<String, String>>(2)
        sitelinks.optJSONObject("ptwiki")?.optString("title")
            ?.takeIf { it.isNotBlank() }?.let { alvos.add("pt" to it) }
        sitelinks.optJSONObject("enwiki")?.optString("title")
            ?.takeIf { it.isNotBlank() }?.let { alvos.add("en" to it) }
        for ((wiki, titulo) in alvos) {
            val texto = runCatching {
                val dados = buscarJson(
                    "https://$wiki.wikipedia.org/w/api.php?action=query" +
                        "&prop=extracts&exintro=1&explaintext=1&redirects=1&format=json" +
                        "&titles=" + encode(titulo),
                )
                val paginas = dados.optJSONObject("query")?.optJSONObject("pages")
                    ?: return@runCatching ""
                if (paginas.length() == 0) return@runCatching ""
                paginas.optJSONObject(paginas.keys().next())?.optString("extract").orEmpty()
            }.getOrDefault("")
            if (texto.isNotBlank()) return limitarSinopse(texto)
        }
        return ""
    }

    // ------------------------------------------------------------------
    // HTTP / JSON
    // ------------------------------------------------------------------

    private fun buscarJson(url: String): JSONObject =
        JSONObject(buscarTexto(url))

    private fun buscarJsonArray(url: String): JSONArray =
        JSONArray(buscarTexto(url))

    private fun buscarTexto(url: String): String {
        val conexao = (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = TIMEOUT_MS
            readTimeout = TIMEOUT_MS
            setRequestProperty("User-Agent", USER_AGENT)
            setRequestProperty("Accept", "application/json")
        }
        try {
            val codigo = conexao.responseCode
            if (codigo !in 200..299) throw IOException("HTTP $codigo")
            return conexao.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
        } finally {
            conexao.disconnect()
        }
    }

    // ------------------------------------------------------------------
    // Parsing de metadados
    // ------------------------------------------------------------------

    private fun fromChannel(channel: Channel): TitleMetadata {
        val titulo = if (channel.kind == ChannelKind.SERIES) {
            channel.seriesTitle.ifBlank { channel.name }
        } else {
            channel.name
        }
        val (_, anoDoTitulo) = limparTitulo(titulo)
        return TitleMetadata(
            titulo = titulo,
            sinopse = channel.descricao,
            ano = channel.ano.takeIf { it > 0 } ?: anoDoTitulo,
            elenco = lista(channel.elenco),
            generos = lista(channel.genero),
            diretor = channel.diretor,
            duracaoMinutos = channel.duracaoMinutos,
            nota = channel.nota,
        )
    }

    private fun mesclar(local: TitleMetadata, online: TitleMetadata?): TitleMetadata {
        if (online == null) return local
        return TitleMetadata(
            titulo = local.titulo.ifBlank { online.titulo },
            sinopse = local.sinopse.ifBlank { online.sinopse },
            ano = local.ano.takeIf { it > 0 } ?: online.ano,
            elenco = local.elenco.ifEmpty { online.elenco },
            generos = local.generos.ifEmpty { online.generos },
            diretor = local.diretor.ifBlank { online.diretor },
            duracaoMinutos = local.duracaoMinutos.takeIf { it > 0 } ?: online.duracaoMinutos,
            nota = local.nota.ifBlank { online.nota },
            fonte = online.fonte.ifBlank { local.fonte },
        )
    }

    private fun rotulo(entidade: JSONObject?): String =
        entidade?.optJSONObject("labels")?.let { labels ->
            labels.optJSONObject("pt")?.optString("value").orEmpty()
                .ifBlank { labels.optJSONObject("en")?.optString("value").orEmpty() }
        }.orEmpty()

    private fun descricao(entidade: JSONObject?): String =
        entidade?.optJSONObject("descriptions")?.let { descriptions ->
            descriptions.optJSONObject("pt")?.optString("value").orEmpty()
                .ifBlank { descriptions.optJSONObject("en")?.optString("value").orEmpty() }
        }.orEmpty()

    private fun aliases(entidade: JSONObject): List<String> {
        val aliases = entidade.optJSONObject("aliases") ?: return emptyList()
        val resultado = ArrayList<String>()
        listOf("pt", "en").forEach { idioma ->
            aliases.optJSONArray(idioma)?.let { array ->
                for (i in 0 until array.length()) {
                    val valor = array.optJSONObject(i)?.optString("value").orEmpty()
                    if (valor.isNotBlank()) resultado.add(valor)
                }
            }
        }
        return resultado
    }

    private fun claimIds(entidade: JSONObject, propriedade: String): List<String> {
        val claims = entidade.optJSONArray(propriedade) ?: return emptyList()
        val resultado = ArrayList<String>(claims.length())
        for (i in 0 until claims.length()) {
            val valor = claims.optJSONObject(i)
                ?.optJSONObject("mainsnak")
                ?.optJSONObject("datavalue")
                ?.optJSONObject("value")
            val id = valor?.optString("id").orEmpty()
            if (id.isNotBlank()) resultado.add(id)
        }
        return resultado
    }

    private fun claimValues(entidade: JSONObject, propriedade: String): List<JSONObject> {
        val claims = entidade.optJSONArray(propriedade) ?: return emptyList()
        val resultado = ArrayList<JSONObject>(claims.length())
        for (i in 0 until claims.length()) {
            claims.optJSONObject(i)
                ?.optJSONObject("mainsnak")
                ?.optJSONObject("datavalue")
                ?.optJSONObject("value")
                ?.let { resultado.add(it) }
        }
        return resultado
    }

    private fun anoDaEntidade(entidade: JSONObject): Int {
        var menor = 0
        listOf("P577", "P580", "P571").forEach { propriedade ->
            claimValues(entidade, propriedade).forEach { valor ->
                val ano = Regex("""[+-](\d{4})""").find(valor.optString("time"))
                    ?.groupValues?.get(1)?.toIntOrNull() ?: 0
                if (ano in 1801..2099) {
                    menor = if (menor == 0) ano else minOf(menor, ano)
                }
            }
        }
        return menor
    }

    private fun duracaoDaEntidade(entidade: JSONObject): Int {
        val valores = claimValues(entidade, "P2047")
        valores.forEach { valor ->
            val quantidade = valor.optString("amount").replace("+", "").toDoubleOrNull() ?: 0.0
            if (quantidade > 0 && valor.optString("unit").contains("Q7727")) {
                return quantidade.roundToInt()
            }
        }
        valores.forEach { valor ->
            val quantidade = valor.optString("amount").replace("+", "").toDoubleOrNull() ?: 0.0
            if (quantidade in 1.0..600.0) return quantidade.roundToInt()
        }
        return 0
    }

    // ------------------------------------------------------------------
    // Cache local
    // ------------------------------------------------------------------

    private fun lerCache(chave: String): TitleMetadata? {
        val bruto = prefs.getString(chave, null) ?: return null
        return runCatching {
            val objeto = JSONObject(bruto)
            if (System.currentTimeMillis() - objeto.optLong("at") > CACHE_TTL_MS) return null
            fromJson(objeto.getJSONObject("data"))
        }.getOrNull()
    }

    private fun gravarCache(chave: String, dados: TitleMetadata) {
        runCatching {
            prefs.edit()
                .putString(
                    chave,
                    JSONObject()
                        .put("at", System.currentTimeMillis())
                        .put("data", toJson(dados))
                        .toString(),
                )
                .apply()
            podarCache()
        }
    }

    private fun podarCache() {
        val todas = prefs.all
        if (todas.size <= MAX_CACHE) return
        val antigas = todas.entries
            .mapNotNull { (chave, valor) ->
                val atualizado = runCatching {
                    JSONObject(valor as String).optLong("at")
                }.getOrDefault(0L)
                chave to atualizado
            }
            .sortedBy { it.second }
            .take(todas.size - MAX_CACHE)
        if (antigas.isEmpty()) return
        val editor = prefs.edit()
        antigas.forEach { (chave, _) -> editor.remove(chave) }
        editor.apply()
    }

    private fun toJson(meta: TitleMetadata): JSONObject = JSONObject()
        .put("titulo", meta.titulo)
        .put("sinopse", meta.sinopse)
        .put("ano", meta.ano)
        .put("elenco", JSONArray(meta.elenco))
        .put("generos", JSONArray(meta.generos))
        .put("diretor", meta.diretor)
        .put("duracao", meta.duracaoMinutos)
        .put("nota", meta.nota)
        .put("fonte", meta.fonte)

    private fun fromJson(objeto: JSONObject): TitleMetadata = TitleMetadata(
        titulo = objeto.optString("titulo"),
        sinopse = objeto.optString("sinopse"),
        ano = objeto.optInt("ano"),
        elenco = listaJson(objeto.optJSONArray("elenco")),
        generos = listaJson(objeto.optJSONArray("generos")),
        diretor = objeto.optString("diretor"),
        duracaoMinutos = objeto.optInt("duracao"),
        nota = objeto.optString("nota"),
        fonte = objeto.optString("fonte"),
    )

    private fun listaJson(array: JSONArray?): List<String> {
        if (array == null) return emptyList()
        val resultado = ArrayList<String>(array.length())
        for (i in 0 until array.length()) {
            val valor = array.optString(i)
            if (valor.isNotBlank()) resultado.add(valor)
        }
        return resultado
    }

    private data class Melhor(
        val id: String,
        val entidade: JSONObject,
        val rotulo: String,
        val descricao: String,
        val nota: Int,
    )

    companion object {
        @Volatile
        private var instance: TitleMetadataRepository? = null

        fun get(context: Context): TitleMetadataRepository =
            instance ?: synchronized(this) {
                instance ?: TitleMetadataRepository(context.applicationContext).also { instance = it }
            }

        private const val PREFS_NAME = "metadata_cache"
        private const val CACHE_TTL_MS = 30L * 24 * 60 * 60 * 1000
        private const val MAX_CACHE = 300
        private const val MAX_MEMORY = 100
        private const val MAX_ELENCO = 10
        private const val TIMEOUT_MS = 9_000
        private const val USER_AGENT = "EFTV/1.5 (https://eftv.com.br)"

        private val TIPOS_FILME = setOf(
            "Q11424", "Q202866", "Q1261214", "Q24856", "Q506240",
            "Q63952888", "Q29168811", "Q93204", "Q17517379",
        )
        private val TIPOS_SERIE = setOf(
            "Q5398426", "Q581714", "Q117467246", "Q1259759", "Q15416", "Q63952888",
        )

        private fun encode(valor: String): String =
            URLEncoder.encode(valor, "UTF-8")

        private fun normalizar(texto: String): String =
            Normalizer.normalize(texto, Normalizer.Form.NFD)
                .replace(Regex("""[\u0300-\u036f]"""), "")
                .lowercase(Locale.ROOT)
                .replace(Regex("""[^a-z0-9]+"""), " ")
                .trim()

        private fun pontuar(consulta: String, titulo: String): Int {
            val q = normalizar(consulta)
            val t = normalizar(titulo)
            if (q.isBlank() || t.isBlank()) return 0
            if (q == t) return 100
            if (t.startsWith(q) || q.startsWith(t)) return 82
            if (t.contains(q) || q.contains(t)) return 74

            val qTokens = q.split(" ").filter { it.length > 1 }
            val tTokens = t.split(" ").filter { it.length > 1 }
            if (qTokens.isEmpty() || tTokens.isEmpty()) return 0
            val comuns = qTokens.count { tTokens.contains(it) }
            val uniao = (qTokens + tTokens).toSet().size
            return (comuns.toDouble() / uniao * 70).roundToInt()
        }

        /** Remove qualidade, ano e marcadores de episodio do titulo. */
        fun limparTitulo(nome: String): Pair<String, Int> {
            var texto = nome.trim()
            var ano = 0
            texto = texto.replace(
                Regex("""\.(mkv|mp4|avi|mov|wmv|flv|webm|m4v|ts)$""", RegexOption.IGNORE_CASE),
                "",
            )
            texto = texto.replace(
                Regex(
                    """^(?:filmes?|s[ée]ries?|series?|canais?|vod|lan[cç]amentos?|cinema)\s*[:\-|]\s*""",
                    RegexOption.IGNORE_CASE,
                ),
                "",
            )
            Regex("""[\[(]\s*((?:19|20)\d{2})\s*[\])]""").find(texto)?.let {
                ano = it.groupValues[1].toIntOrNull() ?: 0
            }
            if (ano == 0) {
                Regex("""\b((?:19|20)\d{2})\b""").find(texto)?.let {
                    ano = it.groupValues[1].toIntOrNull() ?: 0
                }
            }
            texto = texto.replace(Regex("""\[[^\]]*]"""), " ")
            texto = texto.replace(Regex("""\((?:19|20)\d{2}\)"""), " ")
            texto = texto.replace(Regex("""\b(?:19|20)\d{2}\b"""), " ")
            texto = texto.replace(
                Regex(
                    """\b(?:4K|UHD|FHD|HD|SD|HDR|LEG|LEGENDADO|DUB|DUBLADO|NOVO|LAN[CÇ]AMENTO|VIP|CAM|TS)\b""",
                    RegexOption.IGNORE_CASE,
                ),
                " ",
            )
            texto = texto.replace(
                Regex(
                    """\b(?:S\d{1,2}\s*E\d{1,3}|T\d{1,2}\s*E\d{1,3}|S\d{1,2}|T\d{1,2}|Temporada\s*\d+|Season\s*\d+)\b""",
                    RegexOption.IGNORE_CASE,
                ),
                " ",
            )
            texto = texto.replace(Regex("""\s*[-–—:|]\s*$"""), " ")
            texto = texto.replace(Regex("""\s{2,}"""), " ").trim()
            return texto to ano
        }

        private fun lista(valor: String): List<String> =
            valor.split(Regex("""\s*[,;|]\s*"""))
                .map { it.trim() }
                .filter { it.isNotEmpty() }

        private fun limparHtml(texto: String): String =
            texto.replace(Regex("""<br\s*/?>""", RegexOption.IGNORE_CASE), "\n")
                .replace(Regex("""</p>""", RegexOption.IGNORE_CASE), "\n\n")
                .replace(Regex("""<[^>]+>"""), "")
                .replace("&nbsp;", " ")
                .replace("&amp;", "&")
                .replace("&quot;", "\"")
                .replace("&#39;", "'")
                .replace("&lt;", "<")
                .replace("&gt;", ">")
                .replace(Regex("""[ \t]{2,}"""), " ")
                .replace(Regex("""\n{3,}"""), "\n\n")
                .trim()

        private fun limitarSinopse(texto: String): String {
            val limpo = limparHtml(texto)
            if (limpo.length <= 1400) return limpo
            val corte = limpo.take(1400)
            val ponto = maxOf(corte.lastIndexOf(". "), corte.lastIndexOf("\n"))
            return (if (ponto > 600) corte.take(ponto + 1) else corte.trim()) + "…"
        }
    }
}
