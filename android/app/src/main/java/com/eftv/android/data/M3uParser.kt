package com.eftv.android.data

import java.io.BufferedReader
import java.net.URI
import java.util.Locale

/**
 * Parser de playlists M3U/M3U8 (formato Xtream Codes / IPTV).
 * Processa linha a linha para nao carregar o arquivo inteiro em memoria.
 */
object M3uParser {

    private val ATTR_REGEX = Regex("""([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"""")
    private const val DEFAULT_GROUP = "Sem categoria"
    private const val DEFAULT_NAME = "Sem nome"

    /** Valores usados por algumas listas como "sem logo". */
    private val INVALID_LOGOS = setOf("xx", "xxx", "tvg-logo=", "null", "none", "-")

    /**
     * Le a playlist.
     *
     * [baseUrl] e a URL de onde a lista foi baixada. Ela resolve logos
     * relativos (`The-Walking-Dead.png`), comuns em listas antigas. Quando a
     * lista vem de assets do APK, [baseUrl] fica nulo.
     */
    fun parse(
        reader: BufferedReader,
        baseUrl: String? = null,
        onChannel: (Channel) -> Unit,
    ): Int {
        var pending: Pending? = null
        var count = 0
        val groups = HashMap<String, String>()

        while (true) {
            val raw = reader.readLine() ?: break
            val line = raw.trim()
            if (line.isEmpty()) continue

            when {
                line.startsWith("#EXTINF", ignoreCase = true) -> {
                    // Uma unica passada: antes cada linha criava uma lista de
                    // MatchResult, um map e outra lista so para os logos.
                    // Em listas de 200 mil itens isso pesava no coletor.
                    val attrs = HashMap<String, String>(8)
                    val logoValues = ArrayList<String>(2)
                    for (match in ATTR_REGEX.findAll(line)) {
                        val chave = match.groupValues[1].lowercase()
                        val valor = match.groupValues[2].trim()
                        attrs[chave] = valor
                        if (chave == "tvg-logo") logoValues.add(valor)
                    }
                    val rawName = nameAfterAttributes(line)
                    val name = rawName
                        .ifBlank { attrs["tvg-name"].orEmpty() }
                        .ifBlank { DEFAULT_NAME }
                    val rawGroup = attrs["group-title"].orEmpty().ifBlank { DEFAULT_GROUP }
                    val metadata = metadataFrom(attrs)
                    pending = Pending(
                        name = name,
                        group = groups.getOrPut(rawGroup) { rawGroup },
                        logo = chooseLogo(logoValues, baseUrl),
                        tvgId = attrs["tvg-id"].orEmpty(),
                        descricao = metadata.descricao,
                        ano = metadata.ano,
                        elenco = metadata.elenco,
                        genero = metadata.genero,
                        nota = metadata.nota,
                        diretor = metadata.diretor,
                        duracaoMinutos = metadata.duracaoMinutos,
                    )
                }

                line.startsWith("#EXTGRP", ignoreCase = true) -> {
                    val group = line.substringAfter(':', "").trim()
                    if (group.isNotEmpty()) {
                        pending?.group = groups.getOrPut(group) { group }
                    }
                }

                line.startsWith("#EXTVLCOPT", ignoreCase = true) -> {
                    val option = line.substringAfter(':', "")
                    when {
                        option.startsWith("http-user-agent=", ignoreCase = true) ->
                            pending?.userAgent = option.substringAfter('=').trim().ifBlank { null }

                        option.startsWith("http-referrer=", ignoreCase = true) ||
                            option.startsWith("http-referer=", ignoreCase = true) ->
                            pending?.referer = option.substringAfter('=', "").trim().ifBlank { null }
                    }
                }

                line.startsWith("#") -> Unit // comentario / metadado

                else -> {
                    val item = pending
                    if (item == null) continue
                    if (!isPlayableUrl(line)) {
                        pending = null
                        continue
                    }
                    onChannel(
                        Channel(
                            name = item.name,
                            group = item.group,
                            logo = item.logo,
                            url = line,
                            tvgId = item.tvgId,
                            userAgent = item.userAgent,
                            referer = item.referer,
                            descricao = item.descricao,
                            ano = item.ano,
                            elenco = item.elenco,
                            genero = item.genero,
                            nota = item.nota,
                            diretor = item.diretor,
                            duracaoMinutos = item.duracaoMinutos,
                        )
                    )
                    count++
                    pending = null
                }
            }
        }
        return count
    }

    /**
     * Metadados opcionais que alguns provedores colocam no #EXTINF.
     * Quando faltam, o app busca em fontes publicas (TitleMetadataRepository).
     */
    private fun metadataFrom(attrs: Map<String, String>): Metadata {
        fun value(vararg keys: String): String {
            for (key in keys) {
                val found = attrs[key].orEmpty().trim()
                if (found.isNotEmpty()) return found
            }
            return ""
        }

        return Metadata(
            descricao = value("tvg-description", "description", "plot", "sinopse", "descricao"),
            ano = parseYear(value("tvg-year", "year", "release-year", "releaseyear", "ano")),
            elenco = value("tvg-cast", "cast", "actors", "elenco", "atores"),
            genero = value("tvg-genre", "genre", "genero", "generos"),
            nota = value("tvg-rating", "rating", "nota", "avaliacao"),
            diretor = value("tvg-director", "director", "diretor"),
            duracaoMinutos = parseMinutes(
                value("tvg-duration", "duration", "duracao", "runtime"),
            ),
        )
    }

    private fun parseYear(value: String): Int =
        Regex("""(?:19|20)\d{2}""").find(value)?.value?.toIntOrNull() ?: 0

    private fun parseMinutes(value: String): Int {
        if (value.isBlank()) return 0
        val hhmm = Regex("""^\s*(\d{1,2}):(\d{2})\s*$""").find(value)
        if (hhmm != null) {
            val horas = hhmm.groupValues[1].toIntOrNull() ?: 0
            val minutos = hhmm.groupValues[2].toIntOrNull() ?: 0
            return horas * 60 + minutos
        }
        val horas = Regex("""(\d+)\s*h""", RegexOption.IGNORE_CASE).find(value)
            ?.groupValues?.get(1)?.toIntOrNull() ?: 0
        val minutos = Regex("""(\d+)\s*(?:min|m)\b""", RegexOption.IGNORE_CASE).find(value)
            ?.groupValues?.get(1)?.toIntOrNull() ?: 0
        if (horas > 0 || minutos > 0) return horas * 60 + minutos
        return Regex("""\d+""").find(value)?.value?.toIntOrNull() ?: 0
    }

    /**
     * Escolhe o logo entre os atributos duplicados.
     *
     * Varias listas repetem `tvg-logo`: um nome relativo e um link absoluto.
     * O absoluto costuma ser o que funciona, entao ele tem prioridade; se so
     * houver relativo, resolvemos contra a URL da playlist.
     */
    private fun chooseLogo(values: List<String>, baseUrl: String?): String {
        val clean = values.map { it.trim() }.filter { it.isNotEmpty() }
        val chosen = clean.lastOrNull { isAbsoluteLogo(it) }
            ?: clean.lastOrNull()
            ?: return ""
        return normalizeLogo(chosen, baseUrl)
    }

    private fun isAbsoluteLogo(value: String): Boolean =
        value.startsWith("http://", ignoreCase = true) ||
            value.startsWith("https://", ignoreCase = true) ||
            value.startsWith("//") ||
            value.startsWith("data:image/", ignoreCase = true)

    private fun normalizeLogo(raw: String, baseUrl: String?): String {
        var value = raw.trim().trim('"', '\'').replace("&amp;", "&")
        if (value.isBlank() || value.lowercase(Locale.ROOT) in INVALID_LOGOS) return ""

        if (value.startsWith("//")) value = "https:$value"
        if (isAbsoluteLogo(value)) return value

        val base = baseUrl?.takeIf {
            it.startsWith("http://", ignoreCase = true) ||
                it.startsWith("https://", ignoreCase = true)
        }
        if (base.isNullOrBlank()) return value

        // URI.resolve nao aceita espaco cru; o nome do arquivo pode ter.
        val relative = value.replace(" ", "%20")
        return runCatching { URI(base).resolve(relative).toString() }.getOrDefault(value)
    }

    /** Nome do canal = texto depois da primeira virgula fora das aspas. */
    private fun nameAfterAttributes(line: String): String {
        var inQuotes = false
        for (index in line.indices) {
            when (line[index]) {
                '"' -> inQuotes = !inQuotes
                ',' -> if (!inQuotes) return line.substring(index + 1).trim()
            }
        }
        return ""
    }

    private fun isPlayableUrl(url: String): Boolean {
        val lower = url.lowercase()
        return lower.startsWith("http://") ||
            lower.startsWith("https://") ||
            lower.startsWith("rtmp://") ||
            lower.startsWith("rtsp://") ||
            lower.startsWith("udp://") ||
            lower.startsWith("rtp://") ||
            lower.startsWith("mms://") ||
            lower.startsWith("mmsh://")
    }

    private class Pending(
        val name: String,
        var group: String,
        val logo: String,
        val tvgId: String,
        val descricao: String,
        val ano: Int,
        val elenco: String,
        val genero: String,
        val nota: String,
        val diretor: String,
        val duracaoMinutos: Int,
        var userAgent: String? = null,
        var referer: String? = null,
    )

    private data class Metadata(
        val descricao: String,
        val ano: Int,
        val elenco: String,
        val genero: String,
        val nota: String,
        val diretor: String,
        val duracaoMinutos: Int,
    )
}
