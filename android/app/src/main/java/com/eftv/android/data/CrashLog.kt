package com.eftv.android.data

import android.content.Context
import android.os.Build
import com.eftv.android.BuildConfig
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Guarda o ultimo erro grave em disco antes de tentar a rede.
 *
 * O envio para o backend pode falhar justamente quando o app esta sem
 * memoria ou sem conexao. O arquivo local garante que o detalhe chegue ao
 * suporte na proxima abertura, com botao de copiar, em vez de se perder.
 */
object CrashLog {

    private const val FILE = "last-crash.txt"
    private const val MAX_CHARS = 12_000

    fun record(context: Context, throwable: Throwable) {
        runCatching {
            val file = file(context)
            // Primeiro o essencial, com alocacao minima: se o heap estiver
            // esgotado, o stacktrace completo pode falhar.
            val resumo = buildString {
                appendLine("EFTV - falha registrada")
                appendLine("Versao: ${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})")
                appendLine("Aparelho: ${Build.MANUFACTURER} ${Build.MODEL}")
                appendLine("Android: ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})")
                appendLine(
                    "Quando: " + SimpleDateFormat(
                        "dd/MM/yyyy HH:mm:ss",
                        Locale.US,
                    ).format(Date()),
                )
                if (ImportTrace.phase.isNotBlank()) {
                    appendLine(
                        "Importacao: ${ImportTrace.phase} - " +
                            "${ImportTrace.imported} itens",
                    )
                }
                appendLine()
                appendLine("${throwable.javaClass.name}: ${throwable.message.orEmpty().take(500)}")
            }
            file.writeText(resumo.take(MAX_CHARS), Charsets.UTF_8)

            val completo = runCatching { LogUtils.redactThrowable(throwable) }.getOrNull()
            if (!completo.isNullOrBlank()) {
                runCatching {
                    file.appendText(
                        "\n\n" + completo.take(MAX_CHARS - resumo.length),
                        Charsets.UTF_8,
                    )
                }
            }
        }
    }

    /** Le e apaga o relatorio pendente (mostrado uma vez ao usuario). */
    fun take(context: Context): String? {
        val file = file(context)
        if (!file.isFile) return null
        val text = runCatching { file.readText(Charsets.UTF_8) }.getOrNull()
        runCatching { file.delete() }
        return text?.takeIf { it.isNotBlank() }
    }

    private fun file(context: Context) = File(context.filesDir, FILE)
}
