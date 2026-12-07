package com.eftv.android

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.SystemClock
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import androidx.preference.ListPreference
import androidx.preference.Preference
import androidx.preference.PreferenceFragmentCompat
import androidx.preference.SwitchPreferenceCompat
import com.eftv.android.data.CatalogStore
import com.eftv.android.data.DeviceIdentity
import com.eftv.android.data.ProfileStore
import com.eftv.android.data.SessionStore
import com.eftv.android.data.api.EftvApi
import com.eftv.android.databinding.ActivitySettingsBinding
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import timber.log.Timber

/**
 * Tela de configuracoes do app.
 *
 * A opcao de conteudo adulto fica DESLIGADA por padrao e NAO aparece na lista:
 * para libera-la, toque 7 vezes seguidas em "Versao do app" (sem aviso na
 * tela). A liberacao vale so para esta visita as configuracoes; ao sair e
 * voltar, a opcao volta a ficar escondida.
 */
class SettingsActivity : AppCompatActivity() {

    private lateinit var binding: ActivitySettingsBinding
    private val session by lazy { SessionStore(this) }
    private val api by lazy { EftvApi(deviceId = DeviceIdentity(this).id) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivitySettingsBinding.inflate(layoutInflater)
        setContentView(binding.root)

        setSupportActionBar(binding.toolbar)
        supportActionBar?.title = getString(R.string.settings_title)
        supportActionBar?.setDisplayHomeAsUpEnabled(true)

        binding.toolbar.setNavigationOnClickListener { onBackPressed() }

        supportFragmentManager.beginTransaction()
            .replace(R.id.settings_container, SettingsFragment())
            .commit()

        // A aba Perfil do "Minha conta" reutiliza este fluxo de exclusao em
        // vez de duplicar a confirmacao e a limpeza local.
        if (intent.getBooleanExtra(EXTRA_CONFIRM_DELETE, false)) {
            binding.root.post { confirmDeleteAccount() }
        }
    }

    override fun onResume() {
        super.onResume()
        TvScreen.apply(this)
    }

    /** Confirmacao antes de apagar a conta (acao irreversivel). */
    fun confirmDeleteAccount() {
        if (session.accessToken().isNullOrBlank()) {
            Toast.makeText(this, R.string.settings_delete_account_login, Toast.LENGTH_LONG).show()
            return
        }
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.settings_delete_account_title)
            .setMessage(R.string.settings_delete_account_message)
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.settings_delete_account_confirm) { _, _ ->
                deleteAccount()
            }
            .show()
    }

    private fun deleteAccount() {
        val token = session.accessToken()
        if (token.isNullOrBlank()) {
            Toast.makeText(this, R.string.settings_delete_account_login, Toast.LENGTH_LONG).show()
            return
        }
        lifecycleScope.launch {
            try {
                api.deleteAccount(token)
                session.clear()
                ProfileStore(this@SettingsActivity).clear()
                CatalogStore.get(this@SettingsActivity).setActiveProfile("")
                Toast.makeText(
                    this@SettingsActivity,
                    R.string.settings_delete_account_done,
                    Toast.LENGTH_LONG,
                ).show()
                startActivity(
                    Intent(this@SettingsActivity, LoginActivity::class.java).apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
                    }
                )
                finish()
            } catch (e: EftvApi.ApiException) {
                Toast.makeText(this@SettingsActivity, e.detail, Toast.LENGTH_LONG).show()
            } catch (e: Exception) {
                Timber.w(e, "Falha ao excluir a conta")
                Toast.makeText(
                    this@SettingsActivity,
                    R.string.settings_delete_account_error,
                    Toast.LENGTH_LONG,
                ).show()
            }
        }
    }

    class SettingsFragment : PreferenceFragmentCompat() {

        private var adultUnlocked = false
        private var versionTaps = 0
        private var lastVersionTapAt = 0L

        override fun onCreatePreferences(savedInstanceState: Bundle?, rootKey: String?) {
            setPreferencesFromResource(R.xml.preferences, rootKey)
            adultUnlocked = savedInstanceState?.getBoolean(
                SettingsActivity.STATE_ADULT_UNLOCKED,
            ) ?: false

            findPreference<Preference>("pref_version")?.summary = BuildConfig.VERSION_NAME

            // Atualizacao do APK sem sair do app: o cliente pode pedir a
            // verificacao a qualquer momento, sem esperar o aviso diario.
            findPreference<Preference>("pref_check_updates")?.setOnPreferenceClickListener {
                startActivity(Intent(requireContext(), UpdateActivity::class.java))
                true
            }

            // Exclusao de conta (Play Store / LGPD).
            findPreference<Preference>("pref_delete_account")?.setOnPreferenceClickListener {
                (activity as? SettingsActivity)?.confirmDeleteAccount()
                true
            }

            // Minha conta: hub de assinatura, perfil, pagamentos e aparelhos.
            findPreference<Preference>("pref_account")?.apply {
                isVisible = !BuildConfig.LOCAL_MODE &&
                    SessionStore(requireContext()).hasSession()
                setOnPreferenceClickListener {
                    startActivity(Intent(requireContext(), AccountActivity::class.java))
                    true
                }
            }

            // Perfis: só faz sentido com conta no backend.
            findPreference<Preference>("pref_profiles")?.apply {
                isVisible = !BuildConfig.LOCAL_MODE &&
                    SessionStore(requireContext()).hasSession()
                setOnPreferenceClickListener {
                    startActivity(Intent(requireContext(), ProfilesActivity::class.java))
                    true
                }
            }

            // Margem de seguranca da TV: so faz sentido (e so aparece) em
            // Android TV / TV box. O valor real fica em TvScreen.
            val tvCategory = findPreference<Preference>("category_tv")
            if (!TvScreen.isTelevision(requireContext())) {
                tvCategory?.isVisible = false
            } else {
                findPreference<ListPreference>(TvScreen.PREF_OVERSCAN_DP)?.apply {
                    isPersistent = false
                    value = TvScreen.overscanDp(requireContext()).toString()
                    setOnPreferenceChangeListener { _, newValue ->
                        val dp = (newValue as? String)?.toIntOrNull()
                            ?: TvScreen.DEFAULT_OVERSCAN_DP
                        TvScreen.setOverscanDp(requireContext(), dp)
                        true
                    }
                }
            }

            // Termos e politica: paginas publicadas no site oficial.
            findPreference<Preference>("pref_terms")?.setOnPreferenceClickListener {
                openUrl(SettingsActivity.URL_TERMOS)
                true
            }
            findPreference<Preference>("pref_privacy")?.setOnPreferenceClickListener {
                openUrl(SettingsActivity.URL_PRIVACIDADE)
                true
            }

            // A opcao de conteudo adulto nasce escondida. O gesto secreto
            // (7 toques na versao) libera o switch apenas nesta visita.
            setupHiddenAdultOption()
            setupVersionUnlock()
        }

        override fun onSaveInstanceState(outState: Bundle) {
            super.onSaveInstanceState(outState)
            outState.putBoolean(SettingsActivity.STATE_ADULT_UNLOCKED, adultUnlocked)
        }

        /** Abre uma pagina oficial no navegador. */
        private fun openUrl(url: String) {
            runCatching {
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
            }
        }

        /**
         * Deixa a opcao de conteudo adulto fora da tela por padrao.
         *
         * Nao basta a playlist ter canais adultos: o switch so aparece depois
         * do gesto secreto, para nao chamar a atencao de quem usa o app.
         */
        private fun setupHiddenAdultOption() {
            val adultPref = findPreference<SwitchPreferenceCompat>(
                SettingsActivity.PREF_SHOW_ADULT,
            ) ?: return
            val category = findPreference<Preference>(
                SettingsActivity.CATEGORY_PRIVACY,
            ) ?: return

            category.isVisible = adultUnlocked
            adultPref.isVisible = adultUnlocked

            // O switch nao grava sozinho: a fonte da verdade e o arquivo que o
            // app le em isAdultContentEnabled(). Antes o PreferenceManager podia
            // usar outro arquivo e a opcao nunca tinha efeito no catalogo.
            adultPref.isPersistent = false
            adultPref.isChecked = SettingsActivity.isAdultContentEnabled(requireContext())
            adultPref.setOnPreferenceChangeListener { _, novoValor ->
                SettingsActivity.setAdultContentEnabled(
                    requireContext(),
                    novoValor == true,
                )
                true
            }
        }

        /** Gesto secreto: 7 toques rapidos na versao do app. */
        private fun setupVersionUnlock() {
            findPreference<Preference>("pref_version")?.setOnPreferenceClickListener {
                val agora = SystemClock.elapsedRealtime()
                if (agora - lastVersionTapAt > SettingsActivity.TAP_WINDOW_MS) versionTaps = 0
                lastVersionTapAt = agora
                versionTaps++
                if (versionTaps >= SettingsActivity.TAPS_TO_UNLOCK) {
                    versionTaps = 0
                    revealAdultOption()
                }
                true
            }
        }

        private fun revealAdultOption() {
            val adultPref = findPreference<Preference>(
                SettingsActivity.PREF_SHOW_ADULT,
            ) ?: return
            val category = findPreference<Preference>(
                SettingsActivity.CATEGORY_PRIVACY,
            ) ?: return
            val context = requireContext().applicationContext

            lifecycleScope.launch {
                val canShow = withContext(Dispatchers.IO) {
                    runCatching {
                        CatalogStore.get(context).hasAdultGroup() ||
                            SettingsActivity.isAdultContentEnabled(context)
                    }.getOrDefault(false)
                }
                if (!isAdded) return@launch
                if (!canShow) {
                    // Playlist sem canais adultos e opcao desligada: nao ha o
                    // que liberar (e o gesto continua invisivel).
                    Toast.makeText(
                        requireContext(),
                        R.string.adult_no_channels,
                        Toast.LENGTH_LONG,
                    ).show()
                    return@launch
                }
                adultUnlocked = true
                category.isVisible = true
                adultPref.isVisible = true
                // A categoria fica acima de "Sobre"; rola ate ela para o
                // gesto nao parecer que nao fez nada.
                view?.post { if (isAdded) scrollToPreference(adultPref) }
                Toast.makeText(
                    requireContext(),
                    R.string.settings_advanced_unlocked,
                    Toast.LENGTH_SHORT,
                ).show()
            }
        }
    }

    companion object {
        /** Abre a confirmacao de exclusao ao vir do hub "Minha conta". */
        const val EXTRA_CONFIRM_DELETE = "confirm_delete"

        /** Chave da preferencia de conteudo adulto. */
        const val PREF_SHOW_ADULT = "pref_show_adult"
        const val PREFS_NAME = "eftv_settings"

        /** Chave da categoria que guarda a opcao de conteudo adulto. */
        private const val CATEGORY_PRIVACY = "category_privacy"

        /** Gesto secreto: toques na versao necessarios para liberar a opcao. */
        private const val TAPS_TO_UNLOCK = 7
        private const val TAP_WINDOW_MS = 1_500L
        private const val STATE_ADULT_UNLOCKED = "state_adult_unlocked"

        /** Paginas legais publicadas no site oficial. */
        const val URL_TERMOS =
            "https://evertonfagundes.github.io/eftv/termos.html"
        const val URL_PRIVACIDADE =
            "https://evertonfagundes.github.io/eftv/privacidade.html"

        /** Verifica se o conteudo adulto esta liberado. */
        @JvmStatic
        fun isAdultContentEnabled(context: Context): Boolean {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            return prefs.getBoolean(PREF_SHOW_ADULT, false)
        }

        /** Define se o conteudo adulto esta liberado. */
        @JvmStatic
        fun setAdultContentEnabled(context: Context, enabled: Boolean) {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            prefs.edit().putBoolean(PREF_SHOW_ADULT, enabled).apply()
        }
    }
}
