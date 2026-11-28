package com.eftv.android.data

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/**
 * Cache local dos perfis e do perfil escolhido neste aparelho.
 *
 * A lista vem do backend, mas fica salva para a tela "Quem está assistindo?"
 * abrir mesmo sem internet. O perfil escolhido é por aparelho (como na
 * Netflix): trocar no celular não troca na TV.
 */
class ProfileStore(context: Context) {

    private val prefs = context.applicationContext.getSharedPreferences(
        PREFS,
        Context.MODE_PRIVATE,
    )

    fun cachedProfiles(): List<ViewerProfile> {
        val raw = prefs.getString(KEY_LIST, null) ?: return emptyList()
        return runCatching {
            val root = JSONObject(raw)
            val array = root.optJSONArray("profiles") ?: JSONArray()
            buildList {
                for (index in 0 until array.length()) {
                    val item = array.optJSONObject(index) ?: continue
                    val profile = ViewerProfile.fromJson(item)
                    if (profile.id.isNotBlank()) add(profile)
                }
            }
        }.getOrDefault(emptyList())
    }

    fun maxProfiles(): Int =
        runCatching {
            val raw = prefs.getString(KEY_LIST, null) ?: return@runCatching MAX_PROFILES
            JSONObject(raw).optInt("max_profiles", MAX_PROFILES)
        }.getOrDefault(MAX_PROFILES).coerceIn(1, MAX_PROFILES)

    fun saveProfiles(profiles: List<ViewerProfile>, maxProfiles: Int = MAX_PROFILES) {
        val array = JSONArray()
        profiles.forEach { array.put(it.toJson()) }
        val root = JSONObject()
            .put("profiles", array)
            .put("max_profiles", maxProfiles.coerceIn(1, MAX_PROFILES))
        prefs.edit().putString(KEY_LIST, root.toString()).apply()

        // Perfil excluído em outro aparelho: não deixa a seleção apontando
        // para um id que não existe mais.
        val selected = selectedId()
        if (selected != null && profiles.none { it.id == selected }) {
            profiles.firstOrNull()?.let { select(it.id) } ?: clearSelection()
        }
    }

    fun selectedId(): String? =
        prefs.getString(KEY_SELECTED, null)?.takeIf { it.isNotBlank() }

    fun selected(): ViewerProfile? {
        val id = selectedId() ?: return null
        return cachedProfiles().firstOrNull { it.id == id }
    }

    fun select(profileId: String) {
        prefs.edit().putString(KEY_SELECTED, profileId).apply()
    }

    fun clearSelection() {
        prefs.edit().remove(KEY_SELECTED).apply()
    }

    /** Chamado no logout/exclusão da conta. */
    fun clear() {
        prefs.edit().clear().apply()
    }

    private companion object {
        const val PREFS = "eftv_profiles"
        const val KEY_LIST = "profiles"
        const val KEY_SELECTED = "selected_profile"
        const val MAX_PROFILES = 5
    }
}
