package com.eftv.android.data

import android.content.Context
import android.graphics.Color
import android.util.TypedValue
import androidx.media3.ui.CaptionStyleCompat
import androidx.media3.ui.PlayerView

/**
 * Preferencias de aparencia das legendas do player.
 *
 * O stream define o texto e o idioma; aqui fica so como ele aparece na tela
 * (tamanho, cor, fundo e contorno). As mesmas opcoes existem no PWA.
 */
data class SubtitleStyle(
    val sizeSp: Int = DEFAULT_SIZE_SP,
    val colorKey: String = "white",
    val backgroundKey: String = "translucent",
    val edgeKey: String = "outline",
) {

    val textColor: Int
        get() = when (colorKey) {
            "yellow" -> 0xFFFFD166.toInt()
            "green" -> 0xFF7BED9F.toInt()
            "cyan" -> 0xFF70E1F5.toInt()
            else -> Color.WHITE
        }

    val backgroundColor: Int
        get() = when (backgroundKey) {
            "none" -> Color.TRANSPARENT
            "black" -> Color.BLACK
            else -> Color.argb(150, 0, 0, 0)
        }

    val edgeType: Int
        get() = when (edgeKey) {
            "none" -> CaptionStyleCompat.EDGE_TYPE_NONE
            "shadow" -> CaptionStyleCompat.EDGE_TYPE_DROP_SHADOW
            else -> CaptionStyleCompat.EDGE_TYPE_OUTLINE
        }

    val edgeColor: Int
        get() = if (edgeKey == "none") Color.TRANSPARENT else Color.BLACK

    fun applyTo(view: PlayerView) {
        val subtitleView = view.subtitleView ?: return
        subtitleView.setApplyEmbeddedStyles(false)
        subtitleView.setApplyEmbeddedFontSizes(false)
        subtitleView.setStyle(
            CaptionStyleCompat(
                textColor,
                backgroundColor,
                Color.TRANSPARENT,
                edgeType,
                edgeColor,
                null,
            ),
        )
        subtitleView.setFixedTextSize(
            TypedValue.COMPLEX_UNIT_SP,
            sizeSp.coerceIn(MIN_SIZE_SP, MAX_SIZE_SP).toFloat(),
        )
    }

    fun save(context: Context) {
        context.applicationContext
            .getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit()
            .putInt(KEY_SIZE, sizeSp.coerceIn(MIN_SIZE_SP, MAX_SIZE_SP))
            .putString(KEY_COLOR, colorKey)
            .putString(KEY_BACKGROUND, backgroundKey)
            .putString(KEY_EDGE, edgeKey)
            .apply()
    }

    companion object {
        const val DEFAULT_SIZE_SP = 18
        const val MIN_SIZE_SP = 12
        const val MAX_SIZE_SP = 30

        val COLOR_KEYS = listOf("white", "yellow", "green", "cyan")
        val BACKGROUND_KEYS = listOf("translucent", "black", "none")
        val EDGE_KEYS = listOf("outline", "shadow", "none")

        private const val PREFS = "eftv_subtitles"
        private const val KEY_SIZE = "size_sp"
        private const val KEY_COLOR = "color"
        private const val KEY_BACKGROUND = "background"
        private const val KEY_EDGE = "edge"

        fun load(context: Context): SubtitleStyle {
            val prefs = context.applicationContext
                .getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            return SubtitleStyle(
                sizeSp = prefs.getInt(KEY_SIZE, DEFAULT_SIZE_SP)
                    .coerceIn(MIN_SIZE_SP, MAX_SIZE_SP),
                colorKey = prefs.getString(KEY_COLOR, "white")
                    ?.takeIf { value -> value in COLOR_KEYS } ?: "white",
                backgroundKey = prefs.getString(KEY_BACKGROUND, "translucent")
                    ?.takeIf { value -> value in BACKGROUND_KEYS } ?: "translucent",
                edgeKey = prefs.getString(KEY_EDGE, "outline")
                    ?.takeIf { value -> value in EDGE_KEYS } ?: "outline",
            )
        }
    }
}
