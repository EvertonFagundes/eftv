package com.eftv.android.ui

import androidx.annotation.ColorRes
import androidx.annotation.DrawableRes
import com.eftv.android.R

/**
 * Avatares embutidos dos perfis. As mesmas chaves existem no PWA, para o
 * perfil ficar igual nos dois clientes.
 */
object AvatarStyle {

    data class Style(
        @DrawableRes val icon: Int,
        @ColorRes val color: Int,
    )

    fun of(key: String): Style = when (key) {
        "movie" -> Style(R.drawable.ic_movie, R.color.cat_movie)
        "series" -> Style(R.drawable.ic_series, R.color.cat_series)
        "live" -> Style(R.drawable.ic_live_tv, R.color.cat_news)
        "sports" -> Style(R.drawable.ic_sports, R.color.cat_sports)
        "music" -> Style(R.drawable.ic_music, R.color.cat_music)
        "kids" -> Style(R.drawable.ic_child_friendly, R.color.cat_child)
        "news" -> Style(R.drawable.ic_news, R.color.cat_abertos)
        else -> Style(R.drawable.ic_star, R.color.cat_all)
    }
}
