package com.eftv.android.data

import android.content.Context
import android.util.LruCache
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import timber.log.Timber
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.text.Normalizer
import java.util.Calendar
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.abs
import kotlin.math.min
import kotlin.math.roundToInt

/** Tipo usado na busca de metadados. */
enum class TitleKind { MOVIE, SERIES }

/**
 * Sinopse, ano, elenco, generos, direcao, roteiro, duracao e ficha tecnica
 * de um filme ou serie.
 */
data class TitleMetadata(
    val titulo: String = "",
    val sinopse: String = "",
    /** Idioma da sinopse: "pt", "en" ou vazio quando veio da playlist. */
    val sinopseIdioma: String = "",
    val ano: Int = 0,
    val elenco: List<String> = emptyList(),
    val generos: List<String> = emptyList(),
    val diretor: String = "",
    val roteiro: String = "",
    val duracaoMinutos: Int = 0,
    val nota: String = "",
    val pais: String = "",
    val idioma: String = "",
    val emissora: String = "",
    val status: String = "",
    val temporadas: Int = 0,
    val episodios: Int = 0,
    val poster: String = "",
    val link: String = "",
    val fonte: String = "",
)

/**
 * Busca metadados em fontes publicas e gratuitas (Wikidata, Wikipedia e
 * TVMaze), sem chave de API.
 *
 * A playlist manda primeiro: quando o provedor ja traz sinopse/ano/elenco nos
 * atributos do #EXTINF, esses valores tem prioridade e a rede so completa o
 * que faltar. O resultado fica em cache por 30 dias no SharedPreferences;
 * "nao encontrado" fica apenas 1 hora e falhas de rede nunca viram cache.
 */
class TitleMetadataRepository private constructor(context: Context) {

    private val prefs = context.applicationContext
        .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val memory = LruCache<String, CacheEntry>(MAX_MEMORY)
    private val emAndamento = ConcurrentHashMap<String, Deferred<FonteResultado>>()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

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
        val limpo = limparTitulo(titulo, "")
        val base = if (local.ano > 0 || limpo.ano <= 0) {
            local
        } else {
            local.copy(ano = limpo.ano)
        }
        if (limpo.titulo.length < 2) return@withContext base

        val chave = chaveCache(kind, limpo, base.ano)
        memory.get(chave)?.let { return@withContext mesclar(base, it.dados) }
        lerCache(chave)?.let {
            memory.put(chave, it)
            return@withContext mesclar(base, it.dados)
        }

        val existente = emAndamento[chave]
        if (existente != null) {
            val compartilhado = runCatching { existente.await() }.getOrNull()
            return@withContext mesclar(base, compartilhado?.dados)
        }

        // Deduplica chamadas simultaneas do mesmo titulo: a segunda espera a
        // primeira em vez de repetir as mesmas requisicoes.
        val nova = scope.async(start = CoroutineStart.LAZY) {
            try {
                buscarOnline(limpo, kind, base.ano)
            } finally {
                emAndamento.remove(chave)
            }
        }
        val anterior = emAndamento.putIfAbsent(chave, nova)
        if (anterior != null) {
            nova.cancel()
            val compartilhado = runCatching { anterior.await() }.getOrNull()
            return@withContext mesclar(base, compartilhado?.dados)
        }

        nova.start()
        val resultado = try {
            nova.await()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Timber.w(e, "Falha ao buscar metadados de %s", limpo.titulo)
            FonteResultado(null, false, true)
        }
        val dados = resultado.dados

        if (dados != null && temConteudo(dados)) {
            gravarCache(chave, dados, CACHE_TTL_MS)
            memory.put(
                chave,
                CacheEntry(dados, true, System.currentTimeMillis() + CACHE_TTL_MS),
            )
        } else if (resultado.respondeu && !resultado.falhou) {
            // "Nao encontrado" so entra no cache quando alguma fonte respondeu
            // e nenhuma falhou por rede/429. Falha de rede nunca vira cache.
            gravarCache(chave, null, CACHE_VAZIO_TTL_MS)
            memory.put(
                chave,
                CacheEntry(null, false, System.currentTimeMillis() + CACHE_VAZIO_TTL_MS),
            )
        }

        mesclar(base, dados)
    }

    // ------------------------------------------------------------------
    // Fontes online
    // ------------------------------------------------------------------

    private suspend fun buscarOnline(
        limpo: TituloLimpo,
        kind: TitleKind,
        anoEsperado: Int,
    ): FonteResultado {
        val variantes = variantesDeBusca(limpo)
        if (variantes.isEmpty()) return FonteResultado(null, false, false)

        // As tres fontes comecam juntas. Um limite por fonte evita que uma API
        // lenta/limitada segure o modal por dezenas de segundos.
        return coroutineScope {
            val wikidata = async(Dispatchers.IO) {
                comLimite { buscarWikidata(variantes, kind, anoEsperado) }
            }
            val tvmaze = async(Dispatchers.IO) {
                comLimite { buscarTvmaze(variantes, kind, anoEsperado) }
            }
            val wikipedia = async(Dispatchers.IO) {
                comLimite { buscarWikipedia(variantes, kind, anoEsperado) }
            }

            val resultados = listOf(wikidata.await(), tvmaze.await(), wikipedia.await())
            FonteResultado(
                dados = combinarFontes(
                    kind,
                    resultados[0].dados,
                    resultados[1].dados,
                    resultados[2].dados,
                ),
                respondeu = resultados.any { it.respondeu },
                falhou = resultados.any { it.falhou },
            )
        }
    }

    private suspend fun comLimite(bloco: suspend () -> FonteResultado): FonteResultado =
        withTimeoutOrNull(LIMITE_FONTE_MS) { bloco() }
            ?: FonteResultado(null, false, true)

    // ------------------------------------------------------------------
    // Wikidata + Wikipedia
    // ------------------------------------------------------------------

    private suspend fun buscarWikidata(
        variantes: List<String>,
        kind: TitleKind,
        anoEsperado: Int,
    ): FonteResultado {
        var respondeu = false
        var falhou = false

        suspend fun tentarIdioma(termo: String, idioma: String): TitleMetadata? {
            return try {
                val url =
                    "https://www.wikidata.org/w/api.php?action=wbsearchentities" +
                        "&search=" + encode(termo) +
                        "&language=$idioma&uselang=$idioma&type=item&limit=10&format=json"
                val dados = buscarJson(url)
                respondeu = true
                val candidatos = dados.optJSONArray("search") ?: return null
                if (candidatos.length() == 0) return null
                avaliarCandidatos(candidatos, kind, anoEsperado, termo)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                falhou = true
                Timber.w(e, "Wikidata: falha em %s (%s)", termo, idioma)
                null
            }
        }

        for (termo in variantes) {
            // Portugues primeiro; ingles so como reserva. Isso reduz
            // requisicoes e evita descricoes em ingles quando existe PT.
            val pt = tentarIdioma(termo, "pt")
            if (pt != null) return FonteResultado(pt, true, falhou)
            val en = tentarIdioma(termo, "en")
            if (en != null) return FonteResultado(en, true, falhou)
        }

        return FonteResultado(null, respondeu, falhou)
    }

    private suspend fun avaliarCandidatos(
        candidatos: JSONArray,
        kind: TitleKind,
        anoEsperado: Int,
        termo: String,
    ): TitleMetadata? {
        val porId = LinkedHashMap<String, JSONObject>()
        for (i in 0 until candidatos.length()) {
            val candidato = candidatos.optJSONObject(i) ?: continue
            val id = candidato.optString("id")
            if (id.isNotBlank() && !porId.containsKey(id)) porId[id] = candidato
        }
        val ids = porId.keys.take(10)
        if (ids.isEmpty()) return null

        val dados = buscarJson(
            "https://www.wikidata.org/w/api.php?action=wbgetentities" +
                "&ids=" + encode(ids.joinToString("|")) +
                "&props=claims|labels|descriptions|sitelinks|aliases" +
                "&languages=pt|en&sitefilter=ptwiki|enwiki&format=json",
        )
        val entidades = dados.optJSONObject("entities") ?: return null
        val aceitos = if (kind == TitleKind.SERIES) TIPOS_SERIE else TIPOS_FILME
        var melhor: Melhor? = null

        ids.forEach { id ->
            val entidade = entidades.optJSONObject(id) ?: return@forEach
            val info = porId[id]
            val rotulo = rotulo(entidade)
                .ifBlank { info?.optString("label").orEmpty() }
            val descricao = descricao(entidade)
                .ifBlank { info?.optString("description").orEmpty() }

            if (pareceRuido(descricao)) return@forEach

            val p31 = claimIds(entidade, "P31")
            if (p31.any { TIPOS_RUIDO.contains(it) }) return@forEach

            val tipoOk = p31.any { aceitos.contains(it) }
            val descricaoOk = descricaoCombinaTipo(descricao, kind)
            if (!tipoOk && !descricaoOk) return@forEach

            val ano = anoDaEntidade(entidade, kind)
            if (anoEsperado > 0 && ano > 0 && abs(anoEsperado - ano) > 4) return@forEach

            var nota = pontuar(termo, rotulo)
            aliases(entidade).forEach { alias ->
                nota = maxOf(nota, pontuar(termo, alias) - 2)
            }
            nota += pontuarAno(anoEsperado, ano)
            if (tipoOk) nota += 20
            if (descricaoOk) nota += 10

            val atual = melhor
            if (atual == null || nota > atual.nota) {
                melhor = Melhor(id, entidade, rotulo, descricao, nota, termo)
            }
        }

        val escolhido = melhor?.takeIf { it.nota >= 50 } ?: return null
        return montarResultadoWikidata(escolhido, kind)
    }

    private suspend fun montarResultadoWikidata(
        melhor: Melhor,
        kind: TitleKind,
    ): TitleMetadata {
        val entidade = melhor.entidade
        val elencoIds = claimIds(entidade, "P161").take(MAX_ELENCO)
        val generoIds = claimIds(entidade, "P136").take(MAX_GENEROS)
        val diretorIds = claimIds(entidade, "P57").take(3)
        val roteiroIds = claimIds(entidade, "P58").take(3)
        val paisIds = claimIds(entidade, "P495").take(3)
        val idiomaIds = claimIds(entidade, "P364").take(2)
        val emissoraIds = if (kind == TitleKind.SERIES) {
            claimIds(entidade, "P449").take(2)
        } else {
            emptyList()
        }

        val todos = (
            elencoIds + generoIds + diretorIds + roteiroIds +
                paisIds + idiomaIds + emissoraIds
            ).filter { it.isNotBlank() }.distinct()

        val rotulos = buscarRotulos(todos)
        val pagina = buscarPaginaWikipedia(entidade.optJSONObject("sitelinks"))
        val mapa = rotulos.mapa

        fun nomes(lista: List<String>): String =
            lista.mapNotNull { mapa[it] }.filter { it.isNotBlank() }.joinToString(", ")

        return TitleMetadata(
            titulo = melhor.rotulo.ifBlank { melhor.termo },
            sinopse = pagina.sinopse,
            sinopseIdioma = pagina.idioma,
            ano = anoDaEntidade(entidade, kind),
            elenco = elencoIds.mapNotNull { mapa[it] }.filter { it.isNotBlank() },
            generos = generoIds.mapNotNull { mapa[it] }.filter { it.isNotBlank() },
            diretor = nomes(diretorIds),
            roteiro = nomes(roteiroIds),
            duracaoMinutos = duracaoDaEntidade(entidade),
            nota = "",
            pais = nomes(paisIds),
            idioma = nomes(idiomaIds),
            emissora = nomes(emissoraIds),
            status = statusDaEntidade(entidade, kind),
            temporadas = if (kind == TitleKind.SERIES) {
                quantidadeDaClaim(entidade, "P2437")
            } else {
                0
            },
            episodios = if (kind == TitleKind.SERIES) {
                quantidadeDaClaim(entidade, "P1113")
            } else {
                0
            },
            poster = pagina.poster.ifBlank { posterDaEntidade(entidade) },
            link = pagina.link.ifBlank { linkDaEntidade(entidade) },
            fonte = if (pagina.sinopse.isNotBlank()) "Wikidata · Wikipédia" else "Wikidata",
        )
    }

    private suspend fun buscarRotulos(ids: List<String>): Rotulos {
        val unicos = ids.filter { it.isNotBlank() }.distinct()
        if (unicos.isEmpty()) return Rotulos(emptyMap(), false)

        val mapa = HashMap<String, String>(unicos.size)
        var falhou = false
        unicos.chunked(50).forEach { lote ->
            try {
                val dados = buscarJson(
                    "https://www.wikidata.org/w/api.php?action=wbgetentities" +
                        "&ids=" + encode(lote.joinToString("|")) +
                        "&props=labels&languages=pt|en&format=json",
                )
                val entidades = dados.optJSONObject("entities") ?: return@forEach
                lote.forEach { id ->
                    val valor = rotulo(entidades.optJSONObject(id))
                    if (valor.isNotBlank()) mapa[id] = valor
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                falhou = true
                Timber.w(e, "Wikidata: falha ao buscar rotulos")
            }
        }
        return Rotulos(mapa, falhou)
    }

    private suspend fun buscarPaginaWikipedia(sitelinks: JSONObject?): PaginaWiki {
        if (sitelinks == null) return PaginaWiki("", "", "", "", false)

        val alvos = ArrayList<Pair<String, String>>(2)
        sitelinks.optJSONObject("ptwiki")?.optString("title")
            ?.takeIf { it.isNotBlank() }?.let { alvos.add("pt" to it) }
        sitelinks.optJSONObject("enwiki")?.optString("title")
            ?.takeIf { it.isNotBlank() }?.let { alvos.add("en" to it) }

        var sinopse = ""
        var poster = ""
        var link = ""
        var idioma = ""
        var falhou = false

        for ((wiki, titulo) in alvos) {
            try {
                val dados = buscarJson(
                    "https://$wiki.wikipedia.org/w/api.php?action=query" +
                        "&prop=extracts|pageimages|info&exintro=1&explaintext=1&redirects=1" +
                        "&piprop=thumbnail&pithumbsize=600&inprop=url&format=json" +
                        "&titles=" + encode(titulo),
                )
                val paginas = dados.optJSONObject("query")?.optJSONObject("pages")
                    ?: continue
                if (paginas.length() == 0) continue
                val pagina = paginas.optJSONObject(paginas.keys().next()) ?: continue
                val extract = pagina.optString("extract")
                val thumb = pagina.optJSONObject("thumbnail")?.optString("source").orEmpty()
                val fullurl = pagina.optString("fullurl")

                if (sinopse.isBlank() && extract.isNotBlank()) {
                    sinopse = limitarSinopse(extract)
                    idioma = wiki
                }
                if (poster.isBlank() && thumb.isNotBlank()) poster = thumb
                if (link.isBlank() && fullurl.isNotBlank()) link = fullurl
                if (sinopse.isNotBlank()) break
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                falhou = true
                Timber.w(e, "Wikipedia: falha em %s (%s)", titulo, wiki)
            }
        }

        return PaginaWiki(sinopse, poster, link, idioma, falhou)
    }

    // ------------------------------------------------------------------
    // TVMaze (series)
    // ------------------------------------------------------------------

    private suspend fun buscarTvmaze(
        variantes: List<String>,
        kind: TitleKind,
        anoEsperado: Int,
    ): FonteResultado {
        if (kind != TitleKind.SERIES) return FonteResultado(null, false, false)

        var respondeu = false
        var falhou = false

        for (termo in variantes) {
            try {
                val lista = buscarJsonArray(
                    "https://api.tvmaze.com/search/shows?q=" + encode(termo),
                )
                respondeu = true
                if (lista.length() == 0) continue

                var melhorNota = -1
                var melhorShow: JSONObject? = null
                for (i in 0 until lista.length()) {
                    val show = lista.optJSONObject(i)?.optJSONObject("show") ?: continue
                    val nome = show.optString("name")
                    if (nome.isBlank()) continue
                    val ano = anoDoTexto(show.optString("premiered"))
                    if (anoEsperado > 0 && ano > 0 && abs(anoEsperado - ano) > 4) continue
                    val nota = pontuar(termo, nome) + pontuarAno(anoEsperado, ano)
                    if (nota > melhorNota) {
                        melhorNota = nota
                        melhorShow = show
                    }
                }

                val escolhido = melhorShow?.takeIf { melhorNota >= 55 } ?: continue
                var show = escolhido
                try {
                    show = buscarJson(
                        "https://api.tvmaze.com/shows/" + escolhido.optInt("id") +
                            "?embed[]=cast&embed[]=seasons",
                    )
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    falhou = true
                    Timber.w(e, "TVMaze: falha ao completar elenco/temporadas")
                }

                return FonteResultado(montarResultadoTvmaze(show, escolhido), true, falhou)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                falhou = true
                Timber.w(e, "TVMaze: falha em %s", termo)
            }
        }

        return FonteResultado(null, respondeu, falhou)
    }

    private fun montarResultadoTvmaze(show: JSONObject, busca: JSONObject): TitleMetadata {
        val elenco = ArrayList<String>()
        show.optJSONObject("_embedded")?.optJSONArray("cast")?.let { cast ->
            for (i in 0 until min(cast.length(), MAX_ELENCO)) {
                val nome = cast.optJSONObject(i)
                    ?.optJSONObject("person")
                    ?.optString("name")
                    .orEmpty()
                if (nome.isNotBlank()) elenco.add(nome)
            }
        }

        var totalEpisodios = 0
        var temOrdem = false
        val temporadas = show.optJSONObject("_embedded")?.optJSONArray("seasons")
        if (temporadas != null) {
            for (i in 0 until temporadas.length()) {
                val ordem = temporadas.optJSONObject(i)?.optInt("episodeOrder", 0) ?: 0
                if (ordem > 0) {
                    totalEpisodios += ordem
                    temOrdem = true
                }
            }
        }
        if (!temOrdem) totalEpisodios = 0

        val rede = show.optJSONObject("network") ?: busca.optJSONObject("network")
        val web = show.optJSONObject("webChannel") ?: busca.optJSONObject("webChannel")
        val emissora = rede?.optString("name").orEmpty()
            .ifBlank { web?.optString("name").orEmpty() }
        val pais = rede?.optJSONObject("country")?.optString("name").orEmpty()
            .ifBlank { web?.optJSONObject("country")?.optString("name").orEmpty() }
        val imagem = show.optJSONObject("image")?.optString("original").orEmpty()
            .ifBlank { show.optJSONObject("image")?.optString("medium").orEmpty() }
            .ifBlank { busca.optJSONObject("image")?.optString("original").orEmpty() }
            .ifBlank { busca.optJSONObject("image")?.optString("medium").orEmpty() }

        val nota = show.optJSONObject("rating")?.optDouble("average", 0.0) ?: 0.0
        val duracao = show.optInt("averageRuntime").takeIf { it > 0 }
            ?: show.optInt("runtime").takeIf { it > 0 }
            ?: 0

        val generos = ArrayList<String>()
        show.optJSONArray("genres")?.let { array ->
            for (i in 0 until min(array.length(), MAX_GENEROS)) {
                val genero = array.optString(i)
                if (genero.isNotBlank()) generos.add(genero)
            }
        }

        return TitleMetadata(
            titulo = show.optString("name").ifBlank { busca.optString("name") },
            sinopse = limitarSinopse(
                show.optString("summary").ifBlank { busca.optString("summary") },
            ),
            sinopseIdioma = "en",
            ano = anoDoTexto(
                show.optString("premiered").ifBlank { busca.optString("premiered") },
            ),
            elenco = elenco,
            generos = generos,
            duracaoMinutos = duracao,
            nota = if (nota > 0) String.format(Locale.ROOT, "%.1f", nota) else "",
            pais = pais,
            idioma = show.optString("language").ifBlank { busca.optString("language") },
            emissora = emissora,
            status = traduzirStatus(
                show.optString("status").ifBlank { busca.optString("status") },
            ),
            temporadas = temporadas?.length() ?: 0,
            episodios = totalEpisodios,
            poster = imagem,
            link = show.optString("url").ifBlank { busca.optString("url") },
            fonte = "TVMaze",
        )
    }

    // ------------------------------------------------------------------
    // Wikipedia (reserva de sinopse/poster)
    // ------------------------------------------------------------------

    private suspend fun buscarWikipedia(
        variantes: List<String>,
        kind: TitleKind,
        anoEsperado: Int,
    ): FonteResultado {
        var respondeu = false
        var falhou = false

        for (termo in variantes) {
            try {
                val consulta = termo + if (kind == TitleKind.SERIES) " série" else " filme"
                val dados = buscarJson(
                    "https://pt.wikipedia.org/w/api.php?action=query&generator=search" +
                        "&gsrsearch=" + encode(consulta) +
                        "&gsrlimit=8&prop=extracts|pageimages|pageprops|info" +
                        "&exintro=1&explaintext=1&piprop=thumbnail&pithumbsize=600" +
                        "&inprop=url&format=json",
                )
                respondeu = true

                val paginas = dados.optJSONObject("query")?.optJSONObject("pages")
                    ?: continue
                var melhorNota = -1
                var melhorPagina: JSONObject? = null
                var melhorExtract = ""

                val chaves = paginas.keys()
                while (chaves.hasNext()) {
                    val pagina = paginas.optJSONObject(chaves.next()) ?: continue
                    val extract = pagina.optString("extract")
                    if (extract.isBlank()) continue
                    if (!pareceTipoWikipedia(extract, kind)) continue

                    val tituloPagina = pagina.optString("title")
                        .replace(Regex("""\s*\([^)]*\)\s*$"""), "")
                    val ano = anoDaWikipedia(extract, pagina.optString("title"))
                    if (anoEsperado > 0 && ano > 0 && abs(anoEsperado - ano) > 4) continue

                    var nota = pontuar(termo, tituloPagina)
                    nota += pontuarAno(anoEsperado, ano)
                    if (nota < 45) continue

                    if (nota > melhorNota) {
                        melhorNota = nota
                        melhorPagina = pagina
                        melhorExtract = extract
                    }
                }

                val pagina = melhorPagina ?: continue
                return FonteResultado(
                    montarResultadoWikipedia(
                        pagina,
                        melhorExtract,
                        anoDaWikipedia(melhorExtract, pagina.optString("title")),
                    ),
                    true,
                    falhou,
                )
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                falhou = true
                Timber.w(e, "Wikipedia: falha em %s", termo)
            }
        }

        return FonteResultado(null, respondeu, falhou)
    }

    private fun montarResultadoWikipedia(
        pagina: JSONObject,
        extract: String,
        ano: Int,
    ): TitleMetadata {
        val titulo = pagina.optString("title")
            .replace(Regex("""\s*\([^)]*\)\s*$"""), "")
        val imagem = pagina.optJSONObject("thumbnail")?.optString("source").orEmpty()
            .ifBlank { pagina.optJSONObject("original")?.optString("source").orEmpty() }
        val link = pagina.optString("fullurl").ifBlank {
            if (pagina.optString("title").isNotBlank()) {
                "https://pt.wikipedia.org/wiki/" +
                    encodeCaminho(pagina.optString("title").replace(" ", "_"))
            } else {
                ""
            }
        }
        return TitleMetadata(
            titulo = titulo,
            sinopse = limitarSinopse(extract),
            sinopseIdioma = "pt",
            ano = ano,
            poster = imagem,
            link = link,
            fonte = "Wikipédia",
        )
    }

    // ------------------------------------------------------------------
    // Combinacao das fontes
    // ------------------------------------------------------------------

    private fun combinarFontes(
        kind: TitleKind,
        wd: TitleMetadata?,
        tv: TitleMetadata?,
        wiki: TitleMetadata?,
    ): TitleMetadata {
        // Prefere sinopse em portugues, venha do Wikidata, Wikipedia ou de
        // uma pagina PT encontrada pela busca. TVMaze fica por ultimo (ingles).
        val comSinopse = listOfNotNull(wd, wiki, tv).filter { it.sinopse.isNotBlank() }
        val preferida = comSinopse.firstOrNull { it.sinopseIdioma == "pt" }
            ?: comSinopse.firstOrNull()

        val castOrdem = if (kind == TitleKind.SERIES) {
            listOf(tv, wd, wiki)
        } else {
            listOf(wd, tv, wiki)
        }
        val generosBase = listOf(wd, wiki, tv)
            .firstOrNull { it != null && it.generos.isNotEmpty() }
            ?.generos
            .orEmpty()

        val fontes = ArrayList<String>()
        listOf(wd, tv, wiki).forEach { fonte ->
            fonte?.fonte?.split(" · ")?.forEach { nome ->
                if (nome.isNotBlank() && !fontes.contains(nome)) fontes.add(nome)
            }
        }

        return TitleMetadata(
            titulo = primeiroTexto(wd?.titulo, wiki?.titulo, tv?.titulo),
            sinopse = preferida?.sinopse.orEmpty(),
            sinopseIdioma = preferida?.sinopseIdioma.orEmpty(),
            ano = primeiroInt(wd?.ano, tv?.ano, wiki?.ano),
            elenco = unirListas(MAX_ELENCO, *castOrdem.map { it?.elenco }.toTypedArray()),
            generos = unirListas(MAX_GENEROS, generosBase),
            diretor = primeiroTexto(wd?.diretor, tv?.diretor, wiki?.diretor),
            roteiro = primeiroTexto(wd?.roteiro, wiki?.roteiro, tv?.roteiro),
            duracaoMinutos = if (kind == TitleKind.SERIES) {
                primeiroInt(tv?.duracaoMinutos, wd?.duracaoMinutos, wiki?.duracaoMinutos)
            } else {
                primeiroInt(wd?.duracaoMinutos, tv?.duracaoMinutos, wiki?.duracaoMinutos)
            },
            nota = primeiroTexto(tv?.nota, wd?.nota, wiki?.nota),
            pais = primeiroTexto(wd?.pais, tv?.pais, wiki?.pais),
            idioma = primeiroTexto(wd?.idioma, tv?.idioma, wiki?.idioma),
            emissora = primeiroTexto(tv?.emissora, wd?.emissora, wiki?.emissora),
            status = primeiroTexto(tv?.status, wd?.status, wiki?.status),
            temporadas = primeiroInt(tv?.temporadas, wd?.temporadas, wiki?.temporadas),
            episodios = primeiroInt(tv?.episodios, wd?.episodios, wiki?.episodios),
            poster = primeiroTexto(tv?.poster, wiki?.poster, wd?.poster),
            link = primeiroTexto(wiki?.link, wd?.link, tv?.link),
            fonte = fontes.joinToString(" · "),
        )
    }

    private fun primeiroTexto(vararg valores: String?): String =
        valores.firstOrNull { !it.isNullOrBlank() }.orEmpty()

    private fun primeiroInt(vararg valores: Int?): Int =
        valores.firstOrNull { it != null && it > 0 } ?: 0

    private fun unirListas(limite: Int, vararg listas: List<String>?): List<String> {
        val vistos = LinkedHashMap<String, String>()
        listas.forEach { lista ->
            lista?.forEach { item ->
                val chave = normalizar(item)
                if (chave.isNotBlank() && !vistos.containsKey(chave)) {
                    vistos[chave] = item.trim()
                }
            }
        }
        return vistos.values.take(limite)
    }

    private fun temConteudo(meta: TitleMetadata?): Boolean {
        if (meta == null) return false
        return meta.sinopse.isNotBlank() ||
            meta.ano > 0 ||
            meta.elenco.isNotEmpty() ||
            meta.generos.isNotEmpty() ||
            meta.diretor.isNotBlank() ||
            meta.roteiro.isNotBlank() ||
            meta.duracaoMinutos > 0 ||
            meta.nota.isNotBlank() ||
            meta.pais.isNotBlank() ||
            meta.idioma.isNotBlank() ||
            meta.emissora.isNotBlank() ||
            meta.status.isNotBlank() ||
            meta.temporadas > 0 ||
            meta.episodios > 0 ||
            meta.poster.isNotBlank() ||
            meta.link.isNotBlank()
    }

    // ------------------------------------------------------------------
    // HTTP / JSON
    // ------------------------------------------------------------------

    private suspend fun buscarJson(url: String): JSONObject = JSONObject(buscarTexto(url))

    private suspend fun buscarJsonArray(url: String): JSONArray = JSONArray(buscarTexto(url))

    private suspend fun buscarTexto(url: String): String {
        var ultimoErro: IOException? = null
        for (tentativa in 0 until MAX_TENTATIVAS) {
            try {
                val resposta = requisitar(url)

                if (resposta.codigo == 429 || resposta.codigo >= 500) {
                    ultimoErro = IOException("HTTP ${resposta.codigo}")
                    if (tentativa < MAX_TENTATIVAS - 1) {
                        delay(esperaPara(resposta, tentativa))
                        continue
                    }
                    break
                }

                if (resposta.codigo !in 200..299) {
                    throw NaoRepetirException("HTTP ${resposta.codigo}")
                }

                val texto = resposta.texto
                val limpo = texto.trimStart()
                if (!limpo.startsWith("{") && !limpo.startsWith("[")) {
                    if (RATE_LIMIT.containsMatchIn(texto)) {
                        ultimoErro = IOException("Limite de requisições")
                        if (tentativa < MAX_TENTATIVAS - 1) {
                            delay(min(1500L * (tentativa + 1), 8000L))
                            continue
                        }
                        break
                    }
                    throw NaoRepetirException("Resposta inválida")
                }
                return texto
            } catch (e: NaoRepetirException) {
                throw e
            } catch (e: CancellationException) {
                throw e
            } catch (e: IOException) {
                ultimoErro = e
                if (tentativa < MAX_TENTATIVAS - 1) {
                    delay(500L * (tentativa + 1))
                    continue
                }
                break
            }
        }
        throw ultimoErro ?: IOException("Falha na consulta")
    }

    private fun requisitar(url: String): RespostaHttp {
        val conexao = (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = TIMEOUT_MS
            readTimeout = TIMEOUT_MS
            setRequestProperty("User-Agent", USER_AGENT)
            setRequestProperty("Accept", "application/json")
        }
        try {
            val codigo = conexao.responseCode
            val retryAfter = conexao.getHeaderField("Retry-After")
                ?.trim()
                ?.toLongOrNull()
                ?: 0L
            val stream = if (codigo in 200..299) conexao.inputStream else conexao.errorStream
            val texto = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            return RespostaHttp(codigo, texto, retryAfter)
        } finally {
            conexao.disconnect()
        }
    }

    private fun esperaPara(resposta: RespostaHttp, tentativa: Int): Long {
        if (resposta.retryAfter > 0) return min(resposta.retryAfter * 1000, 8000L)
        return if (resposta.codigo == 429) {
            min(1500L * (tentativa + 1), 8000L)
        } else {
            600L * (tentativa + 1)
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
        val limpo = limparTitulo(titulo, "")
        return TitleMetadata(
            titulo = limpo.titulo.ifBlank { titulo },
            sinopse = channel.descricao,
            ano = channel.ano.takeIf { it > 0 } ?: limpo.ano,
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
            sinopseIdioma = if (local.sinopse.isNotBlank()) {
                local.sinopseIdioma
            } else {
                online.sinopseIdioma
            },
            ano = local.ano.takeIf { it > 0 } ?: online.ano,
            elenco = unirListas(MAX_ELENCO, local.elenco, online.elenco),
            generos = unirListas(MAX_GENEROS, local.generos, online.generos),
            diretor = local.diretor.ifBlank { online.diretor },
            roteiro = local.roteiro.ifBlank { online.roteiro },
            duracaoMinutos = local.duracaoMinutos.takeIf { it > 0 } ?: online.duracaoMinutos,
            nota = local.nota.ifBlank { online.nota },
            pais = local.pais.ifBlank { online.pais },
            idioma = local.idioma.ifBlank { online.idioma },
            emissora = local.emissora.ifBlank { online.emissora },
            status = local.status.ifBlank { online.status },
            temporadas = online.temporadas.takeIf { it > 0 } ?: local.temporadas,
            episodios = online.episodios.takeIf { it > 0 } ?: local.episodios,
            poster = local.poster.ifBlank { online.poster },
            link = local.link.ifBlank { online.link },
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

    private fun claimTextos(entidade: JSONObject, propriedade: String): List<String> {
        val claims = entidade.optJSONArray(propriedade) ?: return emptyList()
        val resultado = ArrayList<String>(claims.length())
        for (i in 0 until claims.length()) {
            val valor = claims.optJSONObject(i)
                ?.optJSONObject("mainsnak")
                ?.optJSONObject("datavalue")
                ?.opt("value")
            if (valor is String && valor.isNotBlank()) resultado.add(valor)
        }
        return resultado
    }

    private fun anoDaEntidade(entidade: JSONObject, kind: TitleKind): Int {
        val propriedades = if (kind == TitleKind.SERIES) {
            listOf("P580", "P577", "P571")
        } else {
            listOf("P577", "P580", "P571")
        }
        var menor = 0
        propriedades.forEach { propriedade ->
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

    private fun quantidadeDaClaim(entidade: JSONObject, propriedade: String): Int {
        claimValues(entidade, propriedade).forEach { valor ->
            val quantidade = valor.optString("amount").replace("+", "")
                .toDoubleOrNull() ?: 0.0
            if (quantidade > 0) return quantidade.roundToInt()
        }
        return 0
    }

    private fun statusDaEntidade(entidade: JSONObject, kind: TitleKind): String {
        if (kind != TitleKind.SERIES) return ""
        return if (claimValues(entidade, "P582").isNotEmpty()) "Encerrada" else ""
    }

    private fun duracaoDaEntidade(entidade: JSONObject): Int {
        val valores = claimValues(entidade, "P2047")
        valores.forEach { valor ->
            val quantidade = valor.optString("amount").replace("+", "")
                .toDoubleOrNull() ?: 0.0
            if (quantidade > 0 && valor.optString("unit").contains("Q7727")) {
                return quantidade.roundToInt()
            }
        }
        valores.forEach { valor ->
            val quantidade = valor.optString("amount").replace("+", "")
                .toDoubleOrNull() ?: 0.0
            if (quantidade in 1.0..600.0) return quantidade.roundToInt()
        }
        return 0
    }

    private fun posterDaEntidade(entidade: JSONObject): String {
        val arquivo = claimTextos(entidade, "P18").firstOrNull().orEmpty()
        if (arquivo.isBlank()) return ""
        return "https://commons.wikimedia.org/wiki/Special:FilePath/" +
            encodeCaminho(arquivo.replace(" ", "_")) + "?width=500"
    }

    private fun linkDaEntidade(entidade: JSONObject): String {
        val links = entidade.optJSONObject("sitelinks")
        val pt = links?.optJSONObject("ptwiki")?.optString("title").orEmpty()
        val en = links?.optJSONObject("enwiki")?.optString("title").orEmpty()
        if (pt.isNotBlank()) {
            return "https://pt.wikipedia.org/wiki/" +
                encodeCaminho(pt.replace(" ", "_"))
        }
        if (en.isNotBlank()) {
            return "https://en.wikipedia.org/wiki/" +
                encodeCaminho(en.replace(" ", "_"))
        }
        val imdb = claimTextos(entidade, "P345").firstOrNull().orEmpty()
        if (imdb.isNotBlank()) {
            return "https://www.imdb.com/title/" + encodeCaminho(imdb) + "/"
        }
        return ""
    }

    // ------------------------------------------------------------------
    // Limpeza de titulo e pontuacao
    // ------------------------------------------------------------------

    private fun variantesDeBusca(limpo: TituloLimpo): List<String> {
        val lista = ArrayList<String>()
        fun adicionar(valor: String?) {
            val texto = valor.orEmpty().replace(Regex("""\s{2,}"""), " ").trim()
            if (texto.length < 2) return
            val chave = normalizar(texto)
            if (chave.isBlank()) return
            if (lista.any { normalizar(it) == chave }) return
            lista.add(texto)
        }

        adicionar(limpo.tituloSemAno)
        adicionar(limpo.titulo)

        val copia = lista.toList()
        copia.forEach { texto ->
            val separador = Regex("""^(.{3,}?)\s+[–—-]\s+(.+)$""").find(texto)
            if (separador != null) adicionar(separador.groupValues[1])
        }
        copia.forEach { texto ->
            val doisPontos = texto.indexOf(':')
            if (doisPontos >= 3) adicionar(texto.substring(0, doisPontos))
        }

        return lista.take(4)
    }

    private fun pontuar(consulta: String, titulo: String): Int {
        val q = normalizar(consulta)
        val t = normalizar(titulo)
        if (q.isBlank() || t.isBlank()) return 0
        if (q == t) return 100
        if (t.startsWith("$q ") || q.startsWith("$t ")) return 86
        if (t.contains(q) || q.contains(t)) return 76

        val qTokens = q.split(" ").filter { it.length > 1 }
        val tTokens = t.split(" ").filter { it.length > 1 }
        if (qTokens.isEmpty() || tTokens.isEmpty()) return 0
        val comuns = qTokens.count { tTokens.contains(it) }
        val uniao = (qTokens + tTokens).toSet().size
        return (comuns.toDouble() / uniao * 70).roundToInt()
    }

    private fun pontuarAno(esperado: Int, candidato: Int): Int {
        if (esperado <= 0 || candidato <= 0) return 0
        return when (abs(esperado - candidato)) {
            0 -> 30
            1 -> 16
            2 -> 6
            in 3..4 -> -8
            else -> -30
        }
    }

    private fun pareceRuido(descricao: String): Boolean {
        val normalizada = normalizar(descricao)
        if (normalizada.isBlank()) return false
        if (normalizada.startsWith("romance")) return true
        return RUIDO_DESCRICAO.containsMatchIn(descricao)
    }

    private fun descricaoCombinaTipo(descricao: String, kind: TitleKind): Boolean {
        val d = normalizar(descricao)
        if (d.isBlank()) return false
        val pareceSerie = Regex(
            """(serie|telesserie|telenovela|minisserie|programa de televisao|sitcom|dorama|anime)""",
        ).containsMatchIn(d)
        val pareceFilme = Regex(
            """(filme|longa metragem|documentario|telefilme)""",
        ).containsMatchIn(d)
        return if (kind == TitleKind.SERIES) {
            !(pareceFilme && !pareceSerie) && pareceSerie
        } else {
            !(pareceSerie && !pareceFilme) && (pareceFilme || d.contains("animacao"))
        }
    }

    private fun pareceTipoWikipedia(extract: String, kind: TitleKind): Boolean {
        val inicio = extract.take(900)
        return if (kind == TitleKind.SERIES) {
            Regex(
                """\b(s[eé]rie|telenovela|miniss[eé]rie|programa de televis[aã]o|sitcom|anime|anima[cç][aã]o televisiva)\b""",
                RegexOption.IGNORE_CASE,
            ).containsMatchIn(inicio)
        } else {
            Regex(
                """\b(filme|longa-metragem|longa metragem|document[aá]rio|telefilme)\b""",
                RegexOption.IGNORE_CASE,
            ).containsMatchIn(inicio)
        }
    }

    private fun anoDaWikipedia(extract: String, tituloPagina: String): Int {
        Regex("""[\[(]\s*((?:19|20)\d{2})\s*[\])]""").find(tituloPagina)?.let {
            return it.groupValues[1].toIntOrNull() ?: 0
        }
        val inicio = extract.take(600)
        Regex(
            """\b(?:de|em|lan[cç]ado em|estread[oa] em|produzid[oa] em)\s+((?:19|20)\d{2})\b""",
            RegexOption.IGNORE_CASE,
        ).find(inicio)?.let {
            return it.groupValues[1].toIntOrNull() ?: 0
        }
        return Regex("""\b((?:19|20)\d{2})\b""").find(inicio)
            ?.groupValues?.get(1)?.toIntOrNull() ?: 0
    }

    private fun anoDoTexto(texto: String): Int =
        Regex("""(?:19|20)\d{2}""").find(texto)?.value?.toIntOrNull() ?: 0

    private fun traduzirStatus(status: String): String = when (status.trim()) {
        "Running" -> "Em exibição"
        "Ended" -> "Encerrada"
        "Canceled", "Cancelled" -> "Cancelada"
        "To Be Determined" -> "A definir"
        "In Development" -> "Em desenvolvimento"
        else -> status.trim()
    }

    // ------------------------------------------------------------------
    // Cache local
    // ------------------------------------------------------------------

    private fun chaveCache(kind: TitleKind, limpo: TituloLimpo, ano: Int): String {
        val base = normalizar(limpo.tituloSemAno.ifBlank { limpo.titulo })
        return kind.name.lowercase(Locale.ROOT) + ":" + base +
            if (ano > 0) ":$ano" else ""
    }

    private fun lerCache(chave: String): CacheEntry? {
        val bruto = prefs.getString(chave, null) ?: return null
        return runCatching {
            val objeto = JSONObject(bruto)
            val expiraEm = objeto.optLong("exp", objeto.optLong("at") + CACHE_TTL_MS)
            if (System.currentTimeMillis() > expiraEm) return null
            val encontrado = objeto.optBoolean("found", true)
            val dados = if (encontrado && objeto.has("data")) {
                fromJson(objeto.getJSONObject("data"))
            } else {
                null
            }
            CacheEntry(dados, encontrado, expiraEm)
        }.getOrNull()
    }

    private fun gravarCache(chave: String, dados: TitleMetadata?, ttl: Long) {
        runCatching {
            val agora = System.currentTimeMillis()
            val objeto = JSONObject()
                .put("at", agora)
                .put("exp", agora + ttl)
                .put("found", dados != null)
            if (dados != null) objeto.put("data", toJson(dados))
            prefs.edit().putString(chave, objeto.toString()).apply()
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
        .put("sinopseIdioma", meta.sinopseIdioma)
        .put("ano", meta.ano)
        .put("elenco", JSONArray(meta.elenco))
        .put("generos", JSONArray(meta.generos))
        .put("diretor", meta.diretor)
        .put("roteiro", meta.roteiro)
        .put("duracao", meta.duracaoMinutos)
        .put("nota", meta.nota)
        .put("pais", meta.pais)
        .put("idioma", meta.idioma)
        .put("emissora", meta.emissora)
        .put("status", meta.status)
        .put("temporadas", meta.temporadas)
        .put("episodios", meta.episodios)
        .put("poster", meta.poster)
        .put("link", meta.link)
        .put("fonte", meta.fonte)

    private fun fromJson(objeto: JSONObject): TitleMetadata = TitleMetadata(
        titulo = objeto.optString("titulo"),
        sinopse = objeto.optString("sinopse"),
        sinopseIdioma = objeto.optString("sinopseIdioma"),
        ano = objeto.optInt("ano"),
        elenco = listaJson(objeto.optJSONArray("elenco")),
        generos = listaJson(objeto.optJSONArray("generos")),
        diretor = objeto.optString("diretor"),
        roteiro = objeto.optString("roteiro"),
        duracaoMinutos = objeto.optInt("duracao"),
        nota = objeto.optString("nota"),
        pais = objeto.optString("pais"),
        idioma = objeto.optString("idioma"),
        emissora = objeto.optString("emissora"),
        status = objeto.optString("status"),
        temporadas = objeto.optInt("temporadas"),
        episodios = objeto.optInt("episodios"),
        poster = objeto.optString("poster"),
        link = objeto.optString("link"),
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

    private fun lista(valor: String): List<String> =
        valor.split(Regex("""\s*[,;|]\s*"""))
            .map { it.trim() }
            .filter { it.isNotEmpty() }

    private fun limparHtml(texto: String): String =
        texto.replace(Regex("""<br\s*/?>""", RegexOption.IGNORE_CASE), "\n")
            .replace(Regex("""</p>""", RegexOption.IGNORE_CASE), "\n\n")
            .replace(Regex("""<[^>]+>"""), "")
            .replace("&nbsp;", " ")
            .replace("&quot;", "\"")
            .replace(Regex("""&#0*39;|&#x27;|&apos;""", RegexOption.IGNORE_CASE), "'")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&mdash;", "—")
            .replace("&ndash;", "–")
            .replace("&hellip;", "…")
            .replace("&amp;", "&")
            .replace("\r", "")
            .replace(Regex("""[ \t]{2,}"""), " ")
            .replace(Regex("""\n{3,}"""), "\n\n")
            .trim()

    private fun limitarSinopse(texto: String): String {
        val limpo = limparHtml(texto)
        if (limpo.length <= MAX_SINOPSE) return limpo
        val corte = limpo.take(MAX_SINOPSE)
        val ponto = maxOf(corte.lastIndexOf(". "), corte.lastIndexOf("\n"))
        return (if (ponto > 800) corte.take(ponto + 1) else corte.trim()) + "…"
    }

    private data class TituloLimpo(
        val titulo: String,
        val tituloSemAno: String,
        val ano: Int,
    )

    private data class FonteResultado(
        val dados: TitleMetadata?,
        val respondeu: Boolean,
        val falhou: Boolean,
    )

    private data class CacheEntry(
        val dados: TitleMetadata?,
        val encontrado: Boolean,
        val expiraEm: Long,
    )

    private data class PaginaWiki(
        val sinopse: String,
        val poster: String,
        val link: String,
        val idioma: String,
        val falhou: Boolean,
    )

    private data class Rotulos(
        val mapa: Map<String, String>,
        val falhou: Boolean,
    )

    private data class Melhor(
        val id: String,
        val entidade: JSONObject,
        val rotulo: String,
        val descricao: String,
        val nota: Int,
        val termo: String,
    )

    private data class RespostaHttp(
        val codigo: Int,
        val texto: String,
        val retryAfter: Long,
    )

    private class NaoRepetirException(message: String) : IOException(message)

    companion object {
        @Volatile
        private var instance: TitleMetadataRepository? = null

        fun get(context: Context): TitleMetadataRepository =
            instance ?: synchronized(this) {
                instance ?: TitleMetadataRepository(context.applicationContext).also { instance = it }
            }

        private const val PREFS_NAME = "metadata_cache"
        private const val CACHE_TTL_MS = 30L * 24 * 60 * 60 * 1000
        private const val CACHE_VAZIO_TTL_MS = 60L * 60 * 1000
        private const val MAX_CACHE = 400
        private const val MAX_MEMORY = 120
        private const val MAX_ELENCO = 12
        private const val MAX_GENEROS = 5
        private const val MAX_SINOPSE = 1800
        private const val MAX_TENTATIVAS = 3
        private const val LIMITE_FONTE_MS = 7_000L
        private const val TIMEOUT_MS = 9_000
        private const val USER_AGENT = "EFTV/1.5 (https://eftv.com.br)"

        private val RATE_LIMIT = Regex(
            """too many requests|rate limit|you are making""",
            RegexOption.IGNORE_CASE,
        )

        private val TIPOS_FILME = setOf(
            "Q11424", "Q202866", "Q1261214", "Q24856", "Q506240",
            "Q63952888", "Q29168811", "Q93204", "Q17517379",
        )
        private val TIPOS_SERIE = setOf(
            "Q5398426", "Q581714", "Q117467246", "Q1259759", "Q15416",
            "Q196600", "Q63952888",
        )
        private val TIPOS_RUIDO = setOf(
            "Q3464665", "Q21191270", "Q13014087", "Q1210827",
        )

        private val RUIDO_DESCRICAO = Regex(
            """(epis[oó]dio|temporada|season|episode|personagem|character|trilha sonora|soundtrack|[aá]lbum|livro|franquia|franchise|s[eé]rie de filmes|film series|jogo|game|videogame|empresa|company|local|bairro|munic[ií]pio|esta[cç][aã]o de televis[aã]o|canal de televis[aã]o|rede de televis[aã]o|programa de r[aá]dio|banda|typeface|fonte tipogr[aá]fica|fam[ií]lia tipogr[aá]fica)""",
            RegexOption.IGNORE_CASE,
        )

        private val PREFIXO_CATEGORIA = Regex(
            """^(?:filmes?|s[ée]ries?|series?|canais?|canal|vod|lan[cç]amentos?|cinema|conte[uú]dos?|cat[aá]logo|todos|destaques?|adultos?|animes?|novelas?|doramas?|document[aá]rios?|infantis?|esportes?|not[ií]cias?)\s*(?:[:\-|/»>–—]|\s{2,})\s*""",
            RegexOption.IGNORE_CASE,
        )

        private val PREFIXO_GENERO = Regex(
            """^(?:a[cç][aã]o|com[eé]dia|drama|terror|suspense|romance|fic[cç][aã]o(?:\s+cient[ií]fica)?|aventura|anima[cç][aã]o|guerra|faroeste|policial|mist[eé]rio|fantasia|fam[ií]lia|document[aá]rio|infantil|nacional|legendado|dublado|lan[cç]amento|oscar|premiado|cl[aá]ssico)\s*[:\-|/»>–—]\s*""",
            RegexOption.IGNORE_CASE,
        )

        private val PALAVRAS_PREFIXO = Regex(
            """(filme|serie|canal|vod|cinema|lancamento|conteudo|catalogo|destaque|adulto|anime|novela|dorama|documentario|infantil|esporte|noticia|acao|comedia|drama|terror|suspense|romance|ficcao|aventura|animacao|guerra|faroeste|policial|misterio|fantasia|familia|nacional|legendado|dublado|oscar|premiado|classico)""",
        )

        private val PREFIXO_COM_DOIS_PONTOS = Regex("""^([^:]{1,45}):\s+(.+)$""")

        private fun encode(valor: String): String =
            URLEncoder.encode(valor, "UTF-8")

        private fun encodeCaminho(valor: String): String =
            URLEncoder.encode(valor, "UTF-8").replace("+", "%20")

        private fun normalizar(texto: String): String =
            Normalizer.normalize(texto, Normalizer.Form.NFD)
                .replace(Regex("""[\u0300-\u036f]"""), "")
                .lowercase(Locale.ROOT)
                .replace("&", " e ")
                .replace(Regex("""[^a-z0-9]+"""), " ")
                .trim()

        private fun limparTitulo(nome: String, grupo: String): TituloLimpo {
            var texto = nome.trim()
            var ano = 0

            // Extensao de arquivo.
            texto = texto.replace(
                Regex(
                    """\.(?:mkv|mp4|avi|mov|wmv|flv|webm|m4v|ts|m3u8)$""",
                    RegexOption.IGNORE_CASE,
                ),
                "",
            )

            // Prefixos do provedor/grupo: "Filmes | Ação:", "Séries | Drama:" etc.
            repeat(2) {
                texto = removerPrefixoDoGrupo(texto, grupo)
                texto = removerPrefixosConhecidos(texto)
            }

            // Marcadores de episodio e o titulo do episodio que vem depois.
            texto = texto.replace(
                Regex("""\bS\d{1,2}\s*E\d{1,3}\b.*$""", RegexOption.IGNORE_CASE),
                " ",
            )
            texto = texto.replace(
                Regex("""\bT\d{1,2}\s*E\d{1,3}\b.*$""", RegexOption.IGNORE_CASE),
                " ",
            )
            texto = texto.replace(
                Regex("""\b\d{1,2}x\d{1,3}\b.*$""", RegexOption.IGNORE_CASE),
                " ",
            )
            texto = texto.replace(
                Regex(
                    """\b(?:temporada|season)\s*\.?\s*\d{1,2}\b.*$""",
                    RegexOption.IGNORE_CASE,
                ),
                " ",
            )
            texto = texto.replace(
                Regex(
                    """\b(?:epis[oó]dio|episode|cap[ií]tulo|cap)\s*\.?\s*\d{1,4}\b.*$""",
                    RegexOption.IGNORE_CASE,
                ),
                " ",
            )

            // Ano entre parenteses/colchetes: guarda como referencia e remove so ele.
            val anosColchetes = Regex("""[\[(]\s*((?:19|20)\d{2})\s*[\])]""")
                .findAll(texto)
                .toList()
            if (anosColchetes.isNotEmpty()) {
                ano = anosColchetes.last().groupValues[1].toIntOrNull() ?: 0
                texto = texto.replace(Regex("""[\[(]\s*(?:19|20)\d{2}\s*[\])]"""), " ")
            }

            // Tags entre colchetes e parenteses conhecidas.
            texto = texto.replace(Regex("""\[[^\]]*]"""), " ")
            texto = texto.replace(
                Regex(
                    """\((?:dublado|legendado|nacional|4k|uhd|hd|sd|hdr|remaster(?:ed|izado)?|extended|vers[aã]o estendida|novo|lan[cç]amento|completo|full)\)""",
                    RegexOption.IGNORE_CASE,
                ),
                " ",
            )

            // Qualidade, idioma, codec e lancamento.
            texto = texto.replace(
                Regex(
                    """\b(?:4K|UHD|FHD|HD|SD|HDR10?|DV|LEG|LEGENDADO|DUB|DUBLADO|NACIONAL|NOVO|LAN[CÇ]AMENTO|VIP|CAM|TS|WEB[- ]?DL|BLU[- ]?RAY|BRRIP|BDRIP|HDRIP|DVD[- ]?RIP|REMUX|X264|X265|H\.?264|H\.?265|HEVC|AAC|AC3|DDP?5\.1|DUAL(?:\s+[AÁ]UDIO)?)\b""",
                    RegexOption.IGNORE_CASE,
                ),
                " ",
            )
            texto = texto.replace(
                Regex("""\b(?:2160|1080|720|480|360)p\b""", RegexOption.IGNORE_CASE),
                " ",
            )
            texto = texto.replace(
                Regex(
                    """\b(?:S\d{1,2}|T\d{1,2}|Temporada\s*\d+|Season\s*\d+)\b""",
                    RegexOption.IGNORE_CASE,
                ),
                " ",
            )

            // Sobras de separadores e espacos.
            texto = texto.replace(Regex("""\s*[-–—:|/»>]\s*$"""), " ")
            texto = texto.replace(Regex("""\s{2,}"""), " ").trim()

            // Ano solto no fim: usa como referencia, mas nao apaga anos que
            // fazem parte do titulo (Blade Runner 2049, 2012, 1984, 1917...).
            var tituloSemAno = ""
            val anoFinal = Regex("""\s*[-–—|]?\s*((?:19|20)\d{2})$""").find(texto)
            if (anoFinal != null && texto.length > anoFinal.groupValues[1].length + 1) {
                val candidato = anoFinal.groupValues[1].toIntOrNull() ?: 0
                val limite = Calendar.getInstance().get(Calendar.YEAR) + 2
                if (candidato in 1900..limite) {
                    tituloSemAno = texto.substring(0, anoFinal.range.first)
                        .replace(Regex("""[\s\-–—|]+$"""), "")
                        .trim()
                    if (ano == 0) ano = candidato
                }
            }

            return TituloLimpo(texto, tituloSemAno, ano)
        }

        private fun removerPrefixoDoGrupo(texto: String, grupo: String): String {
            var t = texto
            val partes = grupo.split(Regex("""\s*[|/»>–—]\s*|\s*:\s*"""))
                .map { it.trim() }
                .filter { it.length >= 2 }
            for (parte in partes) {
                val re = Regex(
                    "^" + Regex.escape(parte) + """\s*(?:[:\-|/»>–—]|\s{2,})\s*""",
                    RegexOption.IGNORE_CASE,
                )
                t = t.replace(re, "")
            }
            return t
        }

        private fun removerPrefixosConhecidos(texto: String): String {
            var t = texto
            repeat(6) {
                val antes = t
                t = t.replace(PREFIXO_CATEGORIA, "")
                t = t.replace(PREFIXO_GENERO, "")
                val doisPontos = PREFIXO_COM_DOIS_PONTOS.find(t)
                if (doisPontos != null &&
                    PALAVRAS_PREFIXO.containsMatchIn(normalizar(doisPontos.groupValues[1]))
                ) {
                    t = doisPontos.groupValues[2]
                }
                if (t == antes) return t
            }
            return t
        }

        /**
         * Remove qualidade, ano e marcadores de episodio do titulo.
         * Mantido publico para testes e para quem so precisa do par titulo/ano.
         */
        fun limparTitulo(nome: String): Pair<String, Int> {
            val limpo = limparTitulo(nome, "")
            return (limpo.tituloSemAno.ifBlank { limpo.titulo }) to limpo.ano
        }
    }
}
