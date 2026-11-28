package com.eftv.android

import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Bundle
import android.util.Base64
import android.view.Gravity
import android.view.View
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import androidx.recyclerview.widget.GridLayoutManager
import com.eftv.android.data.CatalogStore
import com.eftv.android.data.DeviceIdentity
import com.eftv.android.data.ProfileStore
import com.eftv.android.data.SessionStore
import com.eftv.android.data.ViewerProfile
import com.eftv.android.data.api.EftvApi
import com.eftv.android.databinding.ActivityProfilesBinding
import com.eftv.android.databinding.DialogProfileEditBinding
import com.eftv.android.ui.AvatarStyle
import com.eftv.android.ui.ProfileAdapter
import com.google.android.material.button.MaterialButton
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import timber.log.Timber
import java.io.ByteArrayOutputStream

/**
 * Seleção e gerenciamento dos perfis da conta.
 *
 * A lista fica em cache para abrir sem internet. Selecionar um perfil troca
 * o escopo de favoritos/histórico/progresso no CatalogStore e devolve
 * RESULT_OK para a tela principal recarregar a lista.
 */
class ProfilesActivity : AppCompatActivity() {

    private lateinit var binding: ActivityProfilesBinding
    private val session by lazy { SessionStore(this) }
    private val profileStore by lazy { ProfileStore(this) }
    private val api by lazy {
        val device = DeviceIdentity(this)
        EftvApi(deviceId = device.id, deviceName = device.name)
    }

    private var profiles: List<ViewerProfile> = emptyList()
    private var maxProfiles = 5
    private var loading = false
    private var loadFailed = false

    /** Callback da foto do diálogo aberto (o launcher é registrado uma vez). */
    private var photoCallback: ((String?) -> Unit)? = null

    private val photoPicker = registerForActivityResult(
        ActivityResultContracts.GetContent(),
    ) { uri ->
        if (uri == null) return@registerForActivityResult
        lifecycleScope.launch {
            val data = imageDataUri(uri)
            if (data == null) {
                Toast.makeText(
                    this@ProfilesActivity,
                    R.string.profiles_photo_error,
                    Toast.LENGTH_LONG,
                ).show()
            } else {
                photoCallback?.invoke(data)
            }
        }
    }

    private val adapter = ProfileAdapter(
        onSelect = ::selectProfile,
        onEdit = { showEditDialog(it) },
        onAdd = { showEditDialog(null) },
    )

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityProfilesBinding.inflate(layoutInflater)
        setContentView(binding.root)

        setSupportActionBar(binding.toolbar)
        supportActionBar?.title = getString(R.string.profiles_title)
        supportActionBar?.setDisplayHomeAsUpEnabled(true)
        binding.toolbar.setNavigationOnClickListener { finish() }

        val columns = if (TvScreen.isTelevision(this)) 4 else 2
        binding.profilesGrid.layoutManager = GridLayoutManager(this, columns)
        binding.profilesGrid.adapter = adapter
        binding.profilesError.setOnClickListener { loadProfiles() }

        profiles = profileStore.cachedProfiles()
        maxProfiles = profileStore.maxProfiles()
        syncActiveProfile()
        render()
        loadProfiles()
    }

    override fun onResume() {
        super.onResume()
        TvScreen.apply(this)
    }

    private fun render() {
        adapter.submit(
            profiles = profiles,
            selectedId = profileStore.selectedId(),
            showAdd = profiles.size < maxProfiles,
        )
        binding.profilesLoading.visibility =
            if (loading && profiles.isEmpty()) View.VISIBLE else View.GONE
        binding.profilesError.visibility =
            if (loadFailed && profiles.isEmpty()) View.VISIBLE else View.GONE
        if (loadFailed && profiles.isEmpty()) {
            binding.profilesError.setText(R.string.profiles_error_load)
        }
    }

    private fun loadProfiles() {
        if (loading) return
        if (BuildConfig.LOCAL_MODE || !session.hasSession()) {
            loadFailed = true
            loading = false
            binding.profilesError.setText(R.string.profiles_error_login)
            render()
            return
        }

        loading = true
        loadFailed = false
        render()
        lifecycleScope.launch {
            try {
                val result = withToken { token -> api.profiles(token) }
                profiles = result.profiles
                maxProfiles = result.maxProfiles.coerceIn(1, 5)
                profileStore.saveProfiles(profiles, maxProfiles)
                syncActiveProfile()
            } catch (e: Exception) {
                Timber.w(e, "Falha ao carregar perfis")
                loadFailed = true
            } finally {
                loading = false
                if (isFinishing || isDestroyed) return@launch
                render()
            }
        }
    }

    /**
     * Garante que o perfil escolhido exista na lista e aplica o escopo no
     * banco local. O primeiro perfil também adota os dados de antes dos perfis.
     */
    private fun syncActiveProfile() {
        if (profiles.isEmpty()) return
        val selected = profileStore.selected()
            ?: profiles.first().also { profileStore.select(it.id) }
        val catalog = CatalogStore.get(this)
        catalog.setActiveProfile(selected.id)
        catalog.adoptLegacyPersonalData(selected.id)
    }

    private fun selectProfile(profile: ViewerProfile) {
        profileStore.select(profile.id)
        val catalog = CatalogStore.get(this)
        catalog.setActiveProfile(profile.id)
        catalog.adoptLegacyPersonalData(profile.id)
        setResult(
            RESULT_OK,
            Intent().putExtra(EXTRA_PROFILE_ID, profile.id),
        )
        Toast.makeText(
            this,
            getString(R.string.profiles_selected, profile.name),
            Toast.LENGTH_SHORT,
        ).show()
        finish()
    }

    private fun showEditDialog(existing: ViewerProfile?) {
        val dialogBinding = DialogProfileEditBinding.inflate(layoutInflater)
        var selectedAvatar = existing?.avatar ?: ViewerProfile.AVATAR_DEFAULT
        var photo = existing?.avatarImage
        var photoRemoved = false

        fun updatePreview() {
            dialogBinding.editAvatar.bind(
                name = dialogBinding.editName.text?.toString().orEmpty().ifBlank {
                    existing?.name ?: getString(R.string.profiles_add)
                },
                avatar = selectedAvatar,
                avatarImage = photo,
            )
            dialogBinding.btnRemovePhoto.visibility =
                if (photo != null) View.VISIBLE else View.GONE
        }

        dialogBinding.editName.setText(existing?.name.orEmpty())
        updatePreview()

        val options = LinkedHashMap<String, FrameLayout>()
        fun refreshOptions() {
            val density = resources.displayMetrics.density
            options.forEach { (key, frame) ->
                val style = AvatarStyle.of(key)
                frame.background = GradientDrawable().apply {
                    shape = GradientDrawable.OVAL
                    setColor(ContextCompat.getColor(this@ProfilesActivity, style.color))
                    if (key == selectedAvatar) {
                        setStroke((3 * density).toInt(), ContextCompat.getColor(
                            this@ProfilesActivity,
                            R.color.on_background,
                        ))
                    }
                }
                frame.contentDescription = key
            }
        }

        val optionSize = (54 * resources.displayMetrics.density).toInt()
        val iconSize = (28 * resources.displayMetrics.density).toInt()
        ViewerProfile.AVATAR_KEYS.forEach { key ->
            val style = AvatarStyle.of(key)
            val frame = FrameLayout(this).apply {
                layoutParams = LinearLayout.LayoutParams(optionSize, optionSize).apply {
                    marginEnd = (8 * resources.displayMetrics.density).toInt()
                }
                isClickable = true
                isFocusable = true
            }
            val icon = ImageView(this).apply {
                layoutParams = FrameLayout.LayoutParams(iconSize, iconSize, Gravity.CENTER)
                setImageResource(style.icon)
                setColorFilter(Color.WHITE)
                contentDescription = null
            }
            frame.addView(icon)
            frame.setOnClickListener {
                selectedAvatar = key
                refreshOptions()
                updatePreview()
            }
            options[key] = frame
            dialogBinding.avatarOptions.addView(frame)
        }
        refreshOptions()

        dialogBinding.editName.addTextChangedListener(
            object : android.text.TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = Unit
                override fun afterTextChanged(s: android.text.Editable?) = updatePreview()
            },
        )

        dialogBinding.btnChoosePhoto.setOnClickListener {
            photoCallback = { data ->
                photo = data
                photoRemoved = false
                updatePreview()
            }
            photoPicker.launch("image/*")
        }
        dialogBinding.btnRemovePhoto.setOnClickListener {
            photo = null
            photoRemoved = true
            updatePreview()
        }

        val dialog = MaterialAlertDialogBuilder(this)
            .setTitle(
                if (existing == null) R.string.profiles_add else R.string.profiles_edit,
            )
            .setView(dialogBinding.root)
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.profiles_save, null)
            .setOnDismissListener { photoCallback = null }
            .create()

        if (existing != null && profiles.size > 1) {
            dialogBinding.btnDeleteProfile.visibility = View.VISIBLE
            dialogBinding.btnDeleteProfile.setOnClickListener {
                confirmDelete(existing, dialog)
            }
        }

        dialog.setOnShowListener {
            dialog.getButton(android.app.AlertDialog.BUTTON_POSITIVE)
                .setOnClickListener {
                    val name = dialogBinding.editName.text?.toString()?.trim().orEmpty()
                    if (name.isBlank()) {
                        dialogBinding.nameLayout.error =
                            getString(R.string.profiles_name_required)
                        return@setOnClickListener
                    }
                    dialogBinding.nameLayout.error = null
                    saveProfile(
                        existing = existing,
                        name = name,
                        avatar = selectedAvatar,
                        photo = photo,
                        photoRemoved = photoRemoved,
                        binding = dialogBinding,
                        dialog = dialog,
                    )
                }
        }
        dialog.show()
    }

    private fun saveProfile(
        existing: ViewerProfile?,
        name: String,
        avatar: String,
        photo: String?,
        photoRemoved: Boolean,
        binding: DialogProfileEditBinding,
        dialog: androidx.appcompat.app.AlertDialog,
    ) {
        val positive = dialog.getButton(android.app.AlertDialog.BUTTON_POSITIVE)
        positive.isEnabled = false
        binding.editError.visibility = View.GONE

        lifecycleScope.launch {
            try {
                val saved = withToken { token ->
                    if (existing == null) {
                        api.createProfile(token, name, avatar, photo)
                    } else {
                        val newPhoto = photo.takeIf { it != existing.avatarImage }
                        api.updateProfile(
                            accessToken = token,
                            profileId = existing.id,
                            name = name,
                            avatar = avatar,
                            avatarImage = newPhoto,
                            clearAvatarImage = photoRemoved ||
                                (photo == null && existing.avatarImage != null),
                        )
                    }
                }

                val updated = profiles.toMutableList()
                val index = updated.indexOfFirst { it.id == saved.id }
                if (index >= 0) updated[index] = saved else updated.add(saved)
                profiles = updated
                profileStore.saveProfiles(profiles, maxProfiles)
                syncActiveProfile()
                render()
                Toast.makeText(
                    this@ProfilesActivity,
                    if (existing == null) R.string.profiles_created else R.string.profiles_updated,
                    Toast.LENGTH_SHORT,
                ).show()
                dialog.dismiss()
                if (existing == null && profiles.size == 1) {
                    selectProfile(saved)
                }
            } catch (e: EftvApi.ApiException) {
                binding.editError.text = e.detail
                binding.editError.visibility = View.VISIBLE
            } catch (e: Exception) {
                Timber.w(e, "Falha ao salvar perfil")
                binding.editError.setText(R.string.profiles_error_load)
                binding.editError.visibility = View.VISIBLE
            } finally {
                positive.isEnabled = true
            }
        }
    }

    private fun confirmDelete(profile: ViewerProfile, dialog: androidx.appcompat.app.AlertDialog) {
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.profiles_delete_title)
            .setMessage(R.string.profiles_delete_message)
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.profiles_delete) { _, _ ->
                deleteProfile(profile, dialog)
            }
            .show()
    }

    private fun deleteProfile(profile: ViewerProfile, dialog: androidx.appcompat.app.AlertDialog) {
        lifecycleScope.launch {
            try {
                withToken { token -> api.deleteProfile(token, profile.id) }
                profiles = profiles.filterNot { it.id == profile.id }
                profileStore.saveProfiles(profiles, maxProfiles)
                syncActiveProfile()
                render()
                dialog.dismiss()
                Toast.makeText(
                    this@ProfilesActivity,
                    R.string.profiles_deleted,
                    Toast.LENGTH_SHORT,
                ).show()
            } catch (e: EftvApi.ApiException) {
                Toast.makeText(this@ProfilesActivity, e.detail, Toast.LENGTH_LONG).show()
            } catch (e: Exception) {
                Timber.w(e, "Falha ao excluir perfil")
                Toast.makeText(
                    this@ProfilesActivity,
                    R.string.profiles_error_load,
                    Toast.LENGTH_LONG,
                ).show()
            }
        }
    }

    private suspend fun <T> withToken(block: suspend (String) -> T): T {
        var token = session.accessToken()
            ?: throw EftvApi.ApiException(401, getString(R.string.profiles_error_login))
        if (session.isAccessTokenExpired()) {
            if (!refreshToken()) {
                throw EftvApi.ApiException(401, getString(R.string.profiles_error_login))
            }
            token = session.accessToken().orEmpty()
        }
        return try {
            block(token)
        } catch (e: EftvApi.ApiException) {
            if (e.statusCode == 401 && refreshToken()) {
                block(session.accessToken().orEmpty())
            } else {
                throw e
            }
        }
    }

    private suspend fun refreshToken(): Boolean {
        val refresh = session.refreshToken() ?: return false
        return try {
            val tokens = api.refresh(refresh)
            session.save(tokens, session.email().orEmpty(), session.isEmailVerified())
            true
        } catch (e: Exception) {
            Timber.w(e, "Falha ao renovar sessão para os perfis")
            false
        }
    }

    /** Lê a imagem escolhida, recorta em quadrado e reduz para 256 px. */
    private suspend fun imageDataUri(uri: Uri): String? = withContext(Dispatchers.IO) {
        runCatching {
            val bytes = contentResolver.openInputStream(uri)?.use { it.readBytes() }
                ?: return@runCatching null
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return@runCatching null

            var sample = 1
            val maxSide = maxOf(bounds.outWidth, bounds.outHeight)
            while (maxSide / sample > 1024) sample *= 2
            val options = BitmapFactory.Options().apply { inSampleSize = sample }
            val decoded = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
                ?: return@runCatching null

            val side = minOf(decoded.width, decoded.height)
            val square = Bitmap.createBitmap(
                decoded,
                (decoded.width - side) / 2,
                (decoded.height - side) / 2,
                side,
                side,
            )
            val scaled = Bitmap.createScaledBitmap(square, 256, 256, true)
            val out = ByteArrayOutputStream()
            scaled.compress(Bitmap.CompressFormat.JPEG, 82, out)
            if (square !== decoded) square.recycle()
            if (scaled !== square) scaled.recycle()
            decoded.recycle()
            "data:image/jpeg;base64," +
                Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
        }.getOrNull()
    }

    companion object {
        const val EXTRA_PROFILE_ID = "profile_id"
    }
}
