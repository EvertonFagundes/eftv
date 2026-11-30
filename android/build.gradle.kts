plugins {
    // AGP 8.5.1+ alinha as bibliotecas nativas em 16 KB no APK. Sem isso o
    // Python/Chaquopy nao carrega em aparelhos novos (Android 15/16).
    id("com.android.application") version "8.5.1" apply false
    id("org.jetbrains.kotlin.android") version "1.9.22" apply false
    // Chaquopy 17.x e a primeira linha com bibliotecas nativas compiladas em
    // 16 KB. A 15.x (Python 3.12) so funciona em aparelhos de 4 KB.
    id("com.chaquo.python") version "17.2.0" apply false
}
