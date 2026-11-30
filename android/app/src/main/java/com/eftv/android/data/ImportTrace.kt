package com.eftv.android.data

import android.content.Context
import android.os.Build
import com.eftv.android.BuildConfig
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Registra em disco em que fase a importacao esta.
 *
 * O app pode ser encerrado pelo Android ou por uma falha nativa (Python,
 * SQLite, biblioteca de video) sem passar pelo handler de excecoes do Java.
 * Nesse caso nao ha stacktrace para enviar. O arquivo sobrevive ao
 * fechamento e a proxima abertura mostra a ultima fase, os itens ja
 * importados e o heap usado, o que permite diagnosticar sem logcat.
 *
 * A escrita e pequena e acontece uma vez por lote (a cada 2.000 canais),
 * entao nao atrapalha a importacao.
 */
object ImportTrace {

    private const val FILE = "import-state.txt"
    private const val MAX_CHARS = 4_000

    @Volatile
    var phase: String = ""
        private set

    @Volatile
    var imported: Int = 0
        private set

    @Volatile
    var total: Int = 0
        private set

    fun start(context: Context) {
        phase = "preparando"
        imported = 0
        total = 0
        write(context, "importando")
    }

    fun update(
        context: Context,
        phase: String,
        imported: Int = this.imported,
        total: Int = this.total,
    ) {
        this.phase = phase
        this.imported = imported
        this.total = total
        write(context, "importando")
    }

    /** Importacao concluida (ou tratada): nao ha o que avisar na proxima abertura. */
    fun finish(context: Context) {
        phase = ""
        imported = 0
        total = 0
        clear(context)
    }

    /**
     * Conteudo do marcador se a ultima execucao morreu no meio da importacao.
     * Devolve null quando a importacao terminou normalmente.
     */
    fun interrupted(context: Context): String? {
        val file = file(context)
        if (!file.isFile) return null
        val text = runCatching { file.readText(Charsets.UTF_8) }.getOrNull().orEmpty()
        return text.takeIf { it.startsWith("importando") }
    }

    fun clear(context: Context) {
        runCatching { file(context).delete() }
    }

    private fun file(context: Context) = File(context.filesDir, FILE)

    private fun write(context: Context, state: String) {
        runCatching {
            val heap = Runtime.getRuntime()
            val texto = buildString {
                appendLine(state)
                appendLine("fase=$phase")
                appendLine("importados=$imported")
                appendLine("total=$total")
                appendLine("versao=${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})")
                appendLine("aparelho=${Build.MANUFACTURER} ${Build.MODEL}")
                appendLine("android=${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})")
                appendLine("heap_usado_mb=${(heap.totalMemory() - heap.freeMemory()) / 1024 / 1024}")
                appendLine("heap_max_mb=${heap.maxMemory() / 1024 / 1024}")
                appendLine(
                    "quando=" + SimpleDateFormat(
                        "dd/MM/yyyy HH:mm:ss",
                        Locale.US,
                    ).format(Date()),
                )
            }
            file(context).writeText(texto.take(MAX_CHARS), Charsets.UTF_8)
        }
    }
}
