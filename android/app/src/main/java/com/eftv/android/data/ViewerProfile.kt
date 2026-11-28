package com.eftv.android.data

import org.json.JSONObject

/**
 * Perfil de exibição da conta (nome + avatar). A conta/assinatura continua
 * sendo uma só; o perfil separa favoritos, histórico e progresso no aparelho.
 */
data class ViewerProfile(
    val id: String,
    val name: String,
    val avatar: String = AVATAR_DEFAULT,
    val avatarImage: String? = null,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("id", id)
        .put("name", name)
        .put("avatar", avatar)
        .put("avatar_image", avatarImage ?: JSONObject.NULL)

    companion object {
        const val AVATAR_DEFAULT = "star"
        val AVATAR_KEYS = listOf(
            "star", "movie", "series", "live", "sports", "music", "kids", "news",
        )

        fun fromJson(json: JSONObject): ViewerProfile = ViewerProfile(
            id = json.optString("id"),
            name = json.optString("name", "Perfil"),
            avatar = json.optString("avatar", AVATAR_DEFAULT)
                .takeIf { it in AVATAR_KEYS } ?: AVATAR_DEFAULT,
            avatarImage = if (json.isNull("avatar_image")) {
                null
            } else {
                json.optString("avatar_image").takeIf { it.isNotBlank() }
            },
        )
    }
}
