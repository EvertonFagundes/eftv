package com.eftv.android

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.os.Build
import android.system.Os
import android.system.OsConstants
import android.widget.Toast
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import timber.log.Timber

/**
 * Guarda falhas que acontecem antes de qualquer tela abrir.
 *
 * O Python do Chaquopy e uma biblioteca nativa. Se ele nao carregar (aparelho
 * incompativel, pouco espaco ou instalacao incompleta), o processo morria
 * antes do login e o Android mostrava "o app parou" em loop, sem dizer o
 * motivo. Agora a tela de entrada mostra o erro e permite copiar os detalhes.
 */
object StartupState {

    @Volatile
    var pythonError: Throwable? = null
        private set

    @Volatile
    private var dialogShown = false

    fun recordPythonError(error: Throwable) {
        pythonError = error
        Timber.e(error, "Falha ao iniciar o Python embutido")
    }

    /** Tamanho da pagina de memoria do aparelho: 4 KB ou 16 KB. */
    fun pageSizeBytes(): Long = runCatching {
        Os.sysconf(OsConstants._SC_PAGESIZE)
    }.getOrDefault(0L)

    fun details(): String = buildString {
        appendLine("Versao: ${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})")
        appendLine("Aparelho: ${Build.MANUFACTURER} ${Build.MODEL}")
        appendLine("Android: ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})")
        appendLine("ABIs: ${Build.SUPPORTED_ABIS.joinToString()}")
        appendLine("Pagina de memoria: ${pageSizeBytes()} bytes")
        pythonError?.let {
            appendLine()
            appendLine(it.stackTraceToString())
        }
    }

    /**
     * Mostra o erro uma vez por processo. Devolve true quando havia falha,
     * para a tela decidir se evita abrir o catalogo automaticamente.
     */
    fun showErrorIfNeeded(activity: Activity): Boolean {
        val error = pythonError ?: return false
        if (dialogShown) return true
        dialogShown = true

        val message = buildString {
            appendLine("O EFTV nao conseguiu iniciar o motor de video neste aparelho.")
            appendLine()
            appendLine(
                "Isso pode acontecer em aparelhos muito novos (Android 15/16 " +
                    "com paginas de 16 KB), com pouco espaco livre ou com a " +
                    "instalacao incompleta.",
            )
            appendLine()
            appendLine(
                "Instale a versao mais recente do APK. Se continuar, envie os " +
                    "detalhes abaixo para o suporte.",
            )
            appendLine()
            appendLine("Detalhes tecnicos:")
            append(details())
        }

        MaterialAlertDialogBuilder(activity)
            .setTitle(R.string.startup_error_title)
            .setMessage(message)
            .setPositiveButton(R.string.startup_error_copy) { _, _ ->
                val clipboard = activity.getSystemService(
                    Context.CLIPBOARD_SERVICE,
                ) as ClipboardManager
                clipboard.setPrimaryClip(ClipData.newPlainText("EFTV", details()))
                Toast.makeText(
                    activity,
                    R.string.startup_error_copied,
                    Toast.LENGTH_SHORT,
                ).show()
            }
            .setNegativeButton(R.string.close, null)
            .setCancelable(false)
            .show()

        Timber.e(error, "Erro de inicializacao exibido ao usuario")
        return true
    }
}
