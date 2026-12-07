package com.eftv.android

import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Typeface
import android.net.Uri
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import com.eftv.android.data.CatalogStore
import com.eftv.android.data.DeviceIdentity
import com.eftv.android.data.ProfileStore
import com.eftv.android.data.SessionStore
import com.eftv.android.data.api.EftvApi
import com.eftv.android.databinding.ActivityAccountBinding
import com.google.android.material.card.MaterialCardView
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.tabs.TabLayout
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import timber.log.Timber
import java.text.DateFormat
import java.text.NumberFormat
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * Hub "Minha conta" do aplicativo Android.
 *
 * Reune, em um unico lugar e apenas para a conta logada no aparelho:
 * assinatura, dados pessoais/seguranca, historico de pagamentos e aparelhos
 * vinculados. Nao e uma tela administrativa: todas as chamadas usam o token
 * do proprio assinante.
 */
class AccountActivity : AppCompatActivity() {

    private lateinit var binding: ActivityAccountBinding
    private val session by lazy { SessionStore(this) }
    private val device by lazy { DeviceIdentity(this) }
    private val api by lazy { EftvApi(deviceId = device.id, deviceName = device.name) }

    private var overview: EftvApi.SubscriptionOverview? = null
    private var account: EftvApi.Profile? = null

    private var subscriptionLoading = false
    private var profileLoading = false
    private var profileSaving = false
    private var passwordChanging = false
    private var paymentsLoading = false
    private var paymentsLoaded = false
    private var devicesLoading = false
    private var devicesLoaded = false

    /** Contador para o indicador global nao apagar enquanto outra acao roda. */
    private var busyCount = 0

    /** Verdadeiro depois de abrir o checkout: ao voltar do navegador, atualiza. */
    private var awaitingPayment = false
    private var started = false

    private val isTelevision: Boolean by lazy {
        packageManager.hasSystemFeature(PackageManager.FEATURE_LEANBACK) ||
            packageManager.hasSystemFeature(PackageManager.FEATURE_TELEVISION)
    }

    private val currencyFormat: NumberFormat by lazy {
        NumberFormat.getCurrencyInstance(Locale("pt", "BR"))
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityAccountBinding.inflate(layoutInflater)
        setContentView(binding.root)

        setSupportActionBar(binding.toolbar)
        supportActionBar?.title = getString(R.string.account_title)
        binding.toolbar.setNavigationOnClickListener { finish() }
        binding.toolbar.subtitle = session.email()

        if (!session.hasSession()) {
            signOut()
            return
        }

        setupTabs()
        setupActions()
        loadProfile()
    }

    override fun onResume() {
        super.onResume()
        TvScreen.apply(this)
        if (!started) {
            started = true
            return
        }
        if (awaitingPayment) {
            awaitingPayment = false
            paymentsLoaded = false
            loadSubscription(silent = true)
        }
    }

    // ------------------------------------------------------------------
    // Abas e acoes
    // ------------------------------------------------------------------

    private fun setupTabs() {
        val titles = listOf(
            R.string.account_tab_subscription,
            R.string.account_tab_profile,
            R.string.account_tab_payments,
            R.string.account_tab_devices,
        )
        titles.forEach { binding.tabs.addTab(binding.tabs.newTab().setText(it)) }
        binding.tabs.addOnTabSelectedListener(object : TabLayout.OnTabSelectedListener {
            override fun onTabSelected(tab: TabLayout.Tab) = showTab(tab.position)
            override fun onTabUnselected(tab: TabLayout.Tab) = Unit
            override fun onTabReselected(tab: TabLayout.Tab) = Unit
        })

        val initial = intent.getIntExtra(EXTRA_TAB, TAB_SUBSCRIPTION)
            .coerceIn(0, titles.lastIndex)
        binding.tabs.getTabAt(initial)?.select()
        showTab(initial)
    }

    private fun showTab(index: Int) {
        binding.panelSubscription.root.visibility =
            if (index == TAB_SUBSCRIPTION) View.VISIBLE else View.GONE
        binding.panelProfile.root.visibility =
            if (index == TAB_PROFILE) View.VISIBLE else View.GONE
        binding.panelPayments.root.visibility =
            if (index == TAB_PAYMENTS) View.VISIBLE else View.GONE
        binding.panelDevices.root.visibility =
            if (index == TAB_DEVICES) View.VISIBLE else View.GONE

        when (index) {
            TAB_SUBSCRIPTION -> if (overview == null) loadSubscription(silent = false)
            TAB_PROFILE -> if (account == null && !profileLoading) loadProfile()
            TAB_PAYMENTS -> if (!paymentsLoaded) loadPayments()
            TAB_DEVICES -> if (!devicesLoaded) loadDevices()
        }
    }

    private fun setupActions() {
        val subscription = binding.panelSubscription
        subscription.subscribeButton.setOnClickListener { startCheckout("credit_card") }
        subscription.pixButton.setOnClickListener { startCheckout("pix") }
        subscription.refreshButton.setOnClickListener { loadSubscription(silent = false) }
        subscription.devicesButton.setOnClickListener {
            binding.tabs.getTabAt(TAB_DEVICES)?.select()
        }
        subscription.cancelButton.setOnClickListener { confirmCancel() }

        val profile = binding.panelProfile
        profile.saveProfileButton.setOnClickListener { saveProfile() }
        profile.changePasswordButton.setOnClickListener { changePassword() }
        profile.logoutButton.setOnClickListener { confirmLogout() }
        profile.deleteAccountButton.setOnClickListener {
            startActivity(
                Intent(this, SettingsActivity::class.java)
                    .putExtra(SettingsActivity.EXTRA_CONFIRM_DELETE, true),
            )
        }

        binding.panelPayments.paymentsRetry.setOnClickListener { loadPayments() }

        val devices = binding.panelDevices
        devices.devicesRetry.setOnClickListener { loadDevices() }
        devices.revokeCurrentButton.setOnClickListener { confirmRevokeCurrent() }
        devices.revokeAllButton.setOnClickListener { confirmRevokeAll() }
    }

    // ------------------------------------------------------------------
    // Conta / perfil
    // ------------------------------------------------------------------

    private fun loadProfile() {
        if (profileLoading) return
        profileLoading = true
        setBusy(true)
        lifecycleScope.launch {
            try {
                val me = withToken { api.me(it) }
                if (isFinishing || isDestroyed) return@launch
                account = me
                session.setEmailVerified(me.emailVerified)
                binding.toolbar.subtitle = me.email
                binding.panelProfile.nameInput.setText(me.fullName.orEmpty())
                binding.panelProfile.emailInput.setText(me.email)
                binding.panelProfile.phoneInput.setText(me.phone.orEmpty())
                binding.panelProfile.emailStatus.setText(
                    if (me.emailVerified) {
                        R.string.account_email_verified
                    } else {
                        R.string.account_email_unverified
                    },
                )
                binding.panelProfile.emailStatus.setTextColor(
                    ContextCompat.getColor(
                        this@AccountActivity,
                        if (me.emailVerified) R.color.success else R.color.warning,
                    ),
                )
            } catch (e: Exception) {
                Timber.w(e, "Falha ao carregar os dados da conta")
                handleAccountError(e, R.string.account_profile_error)
            } finally {
                profileLoading = false
                setBusy(false)
            }
        }
    }

    private fun saveProfile() {
        if (profileSaving) return
        val name = binding.panelProfile.nameInput.text?.toString()?.trim().orEmpty()
        val phone = binding.panelProfile.phoneInput.text?.toString()?.trim().orEmpty()
        if (name.isBlank()) {
            binding.panelProfile.nameLayout.error = getString(R.string.account_name_required)
            return
        }
        binding.panelProfile.nameLayout.error = null

        profileSaving = true
        setBusy(true)
        lifecycleScope.launch {
            try {
                val updated = withToken {
                    api.updateMe(it, fullName = name, phone = phone)
                }
                account = updated
                binding.panelProfile.nameInput.setText(updated.fullName.orEmpty())
                binding.panelProfile.phoneInput.setText(updated.phone.orEmpty())
                Toast.makeText(
                    this@AccountActivity,
                    R.string.account_profile_saved,
                    Toast.LENGTH_SHORT,
                ).show()
            } catch (e: Exception) {
                Timber.w(e, "Falha ao salvar os dados da conta")
                handleAccountError(e, R.string.account_profile_error)
            } finally {
                profileSaving = false
                setBusy(false)
            }
        }
    }

    private fun changePassword() {
        if (passwordChanging) return
        val current = binding.panelProfile.currentPasswordInput.text?.toString().orEmpty()
        val newPassword = binding.panelProfile.newPasswordInput.text?.toString().orEmpty()
        val confirmation = binding.panelProfile.confirmPasswordInput.text?.toString().orEmpty()

        binding.panelProfile.currentPasswordLayout.error = null
        binding.panelProfile.newPasswordLayout.error = null
        binding.panelProfile.confirmPasswordLayout.error = null

        if (current.isBlank()) {
            binding.panelProfile.currentPasswordLayout.error =
                getString(R.string.account_current_password_required)
            return
        }
        if (newPassword.length < 8) {
            binding.panelProfile.newPasswordLayout.error =
                getString(R.string.account_password_short)
            return
        }
        if (newPassword != confirmation) {
            binding.panelProfile.confirmPasswordLayout.error =
                getString(R.string.account_password_mismatch)
            return
        }

        passwordChanging = true
        setBusy(true)
        lifecycleScope.launch {
            try {
                withToken {
                    api.updateMe(
                        accessToken = it,
                        password = newPassword,
                        currentPassword = current,
                    )
                }
                Toast.makeText(
                    this@AccountActivity,
                    R.string.account_password_done,
                    Toast.LENGTH_LONG,
                ).show()
                signOut()
            } catch (e: Exception) {
                Timber.w(e, "Falha ao alterar a senha")
                handleAccountError(e, R.string.account_password_error)
            } finally {
                passwordChanging = false
                setBusy(false)
            }
        }
    }

    private fun confirmLogout() {
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.account_logout_title)
            .setMessage(R.string.account_logout_message)
            .setPositiveButton(R.string.account_logout) { _, _ -> signOut() }
            .setNegativeButton(R.string.back, null)
            .show()
    }

    private fun signOut() {
        session.clear()
        ProfileStore(this).clear()
        CatalogStore.get(this).setActiveProfile("")
        startActivity(
            Intent(this, LoginActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
            },
        )
        finish()
    }

    // ------------------------------------------------------------------
    // Assinatura
    // ------------------------------------------------------------------

    private fun loadSubscription(silent: Boolean) {
        if (subscriptionLoading) return
        if (session.accessToken().isNullOrBlank()) {
            signOut()
            return
        }
        subscriptionLoading = true
        if (!silent) setBusy(true)
        setSubscriptionButtonsEnabled(false)

        lifecycleScope.launch {
            try {
                val result = withToken { api.subscriptionOverview(it) }
                if (isFinishing || isDestroyed) return@launch
                overview = result
                renderSubscription(result)
            } catch (e: Exception) {
                Timber.w(e, "Falha ao carregar a assinatura")
                handleAccountError(e, R.string.subscription_load_error)
            } finally {
                subscriptionLoading = false
                if (!silent) setBusy(false)
                if (!isFinishing && !isDestroyed) setSubscriptionButtonsEnabled(true)
            }
        }
    }

    private fun renderSubscription(overview: EftvApi.SubscriptionOverview) {
        val panel = binding.panelSubscription
        panel.priceText.text = currencyFormat.format(overview.priceCents / 100.0)
        panel.priceCaption.setText(
            if (overview.status == "active" && !overview.autoRenew && !overview.cancelAtPeriodEnd) {
                R.string.subscription_price_caption_pix
            } else {
                R.string.subscription_price_caption
            },
        )
        panel.benefitsText.text = getString(
            R.string.subscription_benefits,
            overview.maxDevices,
            overview.maxStreams,
        )
        renderPayment(overview)

        val periodEnd = formatDate(overview.currentPeriodEnd)
        val trialEnd = formatDate(overview.trialEnd)
        val days = resources.getQuantityString(
            R.plurals.subscription_days_remaining,
            overview.daysRemaining,
            overview.daysRemaining,
        )

        when {
            overview.hasAccess && overview.status == "trial" -> {
                panel.statusTitle.text = getString(R.string.subscription_status_trial)
                panel.statusDetail.text = getString(
                    R.string.subscription_trial_detail,
                    days,
                    trialEnd ?: periodEnd.orEmpty(),
                )
                showSubscribe(true, R.string.subscription_subscribe_now)
            }

            overview.hasAccess -> {
                panel.statusTitle.text = getString(R.string.subscription_status_active)
                panel.statusDetail.text = when {
                    overview.cancelAtPeriodEnd -> getString(
                        R.string.subscription_cancelled_detail,
                        periodEnd.orEmpty(),
                    )
                    overview.status == "active" && !overview.autoRenew -> getString(
                        R.string.subscription_active_detail_pix,
                        periodEnd.orEmpty(),
                    )
                    else -> getString(
                        R.string.subscription_active_detail,
                        days,
                        periodEnd.orEmpty(),
                    )
                }
                showSubscribe(false, R.string.subscription_subscribe_now)
                panel.cancelButton.visibility =
                    if (
                        overview.cancelAtPeriodEnd ||
                        (overview.status == "active" && !overview.autoRenew)
                    ) {
                        View.GONE
                    } else {
                        View.VISIBLE
                    }
            }

            overview.status == "pending" -> {
                panel.statusTitle.text = getString(R.string.subscription_status_pending)
                panel.statusDetail.setText(R.string.subscription_pending_detail)
                showSubscribe(true, R.string.subscription_continue_payment)
            }

            else -> {
                panel.statusTitle.text = getString(R.string.subscription_status_inactive)
                panel.statusDetail.setText(R.string.subscription_inactive_detail)
                showSubscribe(true, R.string.subscription_subscribe_now)
            }
        }
    }

    private fun renderPayment(overview: EftvApi.SubscriptionOverview) {
        val method = overview.paymentMethod
        val view = binding.panelSubscription.paymentText
        when {
            method.isNullOrBlank() -> view.visibility = View.GONE

            else -> {
                val brand = paymentBrand(method)
                val lastFour = overview.paymentLastFour
                view.text = if (lastFour.isNullOrBlank()) {
                    getString(R.string.subscription_payment_method, brand)
                } else {
                    getString(R.string.subscription_payment_card, brand, lastFour)
                }
                view.visibility = View.VISIBLE
            }
        }
    }

    private fun paymentBrand(method: String): String = when (method.lowercase()) {
        "visa" -> "Visa"
        "master", "mastercard" -> "Mastercard"
        "elo" -> "Elo"
        "amex" -> "American Express"
        "hipercard" -> "Hipercard"
        "cabal" -> "Cabal"
        "naranja" -> "Naranja X"
        "pagoseguro" -> "PagoSeguro"
        "credipago" -> "Credipago"
        else -> method.replaceFirstChar { it.uppercase() }
    }

    private fun showSubscribe(visible: Boolean, labelRes: Int) {
        val panel = binding.panelSubscription
        panel.subscribeButton.visibility = if (visible) View.VISIBLE else View.GONE
        panel.pixButton.visibility = if (visible) View.VISIBLE else View.GONE
        panel.paymentNote.visibility = if (visible) View.VISIBLE else View.GONE
        panel.subscribeButton.setText(labelRes)
        panel.cancelButton.visibility = View.GONE
    }

    private fun setSubscriptionButtonsEnabled(enabled: Boolean) {
        val panel = binding.panelSubscription
        panel.subscribeButton.isEnabled = enabled
        panel.pixButton.isEnabled = enabled
        panel.refreshButton.isEnabled = enabled
        panel.devicesButton.isEnabled = enabled
        panel.cancelButton.isEnabled = enabled
    }

    private fun startCheckout(paymentMethod: String) {
        if (paymentMethod == "pix") {
            MaterialAlertDialogBuilder(this)
                .setTitle(R.string.subscription_pix_title)
                .setMessage(R.string.subscription_pix_message)
                .setPositiveButton(R.string.subscription_pix_confirm) { _, _ ->
                    launchCheckout("pix")
                }
                .setNegativeButton(R.string.back, null)
                .show()
            return
        }
        launchCheckout("credit_card")
    }

    private fun launchCheckout(paymentMethod: String) {
        val current = overview ?: return
        if (session.accessToken().isNullOrBlank()) {
            signOut()
            return
        }

        setSubscriptionButtonsEnabled(false)
        setBusy(true)
        lifecycleScope.launch {
            try {
                val checkout = withContext(Dispatchers.IO) {
                    withToken {
                        // "android" faz o Mercado Pago voltar para a pagina
                        // com app=1, que reabre o app em eftv://open.
                        api.createCheckout(
                            it,
                            current.planId,
                            appPlatform = "android",
                            paymentMethod = paymentMethod,
                        )
                    }
                }
                if (isTelevision) {
                    awaitingPayment = true
                    showCheckoutQr(checkout.initPoint)
                } else {
                    openBrowser(checkout.initPoint)
                    awaitingPayment = true
                    MaterialAlertDialogBuilder(this@AccountActivity)
                        .setTitle(R.string.subscription_checkout_title)
                        .setMessage(R.string.subscription_checkout_message)
                        .setPositiveButton(R.string.close, null)
                        .show()
                }
            } catch (e: EftvApi.ApiException) {
                if (e.statusCode == 409) {
                    Toast.makeText(
                        this@AccountActivity,
                        R.string.subscription_already_active,
                        Toast.LENGTH_LONG,
                    ).show()
                    loadSubscription(silent = true)
                } else {
                    handleAccountError(e, R.string.subscription_checkout_error)
                }
            } catch (e: Exception) {
                Timber.w(e, "Falha ao criar o checkout")
                handleAccountError(e, R.string.subscription_checkout_error)
            } finally {
                setSubscriptionButtonsEnabled(true)
                setBusy(false)
            }
        }
    }

    private fun showCheckoutQr(initPoint: String) {
        val qr = com.eftv.android.ui.QrCode.bitmap(initPoint, sizePx = 680)
        if (qr == null) {
            openBrowser(initPoint)
            return
        }

        val density = resources.displayMetrics.density
        val image = android.widget.ImageView(this).apply {
            setImageBitmap(qr)
            contentDescription = getString(R.string.subscription_qr_content_description)
        }
        val hint = TextView(this).apply {
            text = getString(R.string.subscription_qr_hint)
            textSize = 16f
            gravity = Gravity.CENTER
            setPadding(0, (16 * density).toInt(), 0, 0)
        }
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(
                (32 * density).toInt(),
                (8 * density).toInt(),
                (32 * density).toInt(),
                0,
            )
            addView(
                image,
                LinearLayout.LayoutParams(
                    (240 * density).toInt(),
                    (240 * density).toInt(),
                ),
            )
            addView(hint)
        }

        var polling = true
        val dialog = MaterialAlertDialogBuilder(this)
            .setTitle(R.string.subscription_qr_title)
            .setView(container)
            .setNegativeButton(R.string.close, null)
            .setOnDismissListener { polling = false }
            .create()
        dialog.show()

        lifecycleScope.launch {
            val deadline = System.currentTimeMillis() + QR_POLL_TIMEOUT_MS
            while (polling && System.currentTimeMillis() < deadline) {
                delay(QR_POLL_INTERVAL_MS)
                if (!polling) break
                val updated = runCatching {
                    withToken { api.subscriptionOverview(it) }
                }.getOrNull() ?: continue
                if (updated.hasAccess && updated.status == "active") {
                    polling = false
                    overview = updated
                    renderSubscription(updated)
                    if (!isFinishing && !isDestroyed) {
                        dialog.dismiss()
                        Toast.makeText(
                            this@AccountActivity,
                            R.string.subscription_qr_activated,
                            Toast.LENGTH_LONG,
                        ).show()
                    }
                    break
                }
            }
        }
    }

    private fun openBrowser(url: String) {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            startActivity(intent)
        } catch (e: ActivityNotFoundException) {
            Timber.w(e, "Nenhum navegador instalado")
            Toast.makeText(this, R.string.subscription_checkout_error, Toast.LENGTH_LONG).show()
        }
    }

    private fun confirmCancel() {
        val current = overview ?: return
        if (current.subscriptionId == null) return
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.subscription_cancel_title)
            .setMessage(R.string.subscription_cancel_message)
            .setPositiveButton(R.string.subscription_cancel_confirm) { _, _ ->
                cancelSubscription(current.subscriptionId)
            }
            .setNegativeButton(R.string.back, null)
            .show()
    }

    private fun cancelSubscription(subscriptionId: String) {
        setBusy(true)
        lifecycleScope.launch {
            try {
                withToken { api.cancelSubscription(it, subscriptionId) }
                Toast.makeText(
                    this@AccountActivity,
                    R.string.subscription_cancel_done,
                    Toast.LENGTH_LONG,
                ).show()
                loadSubscription(silent = true)
            } catch (e: Exception) {
                Timber.w(e, "Falha ao cancelar a assinatura")
                handleAccountError(e, R.string.subscription_cancel_error)
            } finally {
                setBusy(false)
            }
        }
    }

    // ------------------------------------------------------------------
    // Pagamentos
    // ------------------------------------------------------------------

    private fun loadPayments() {
        if (paymentsLoading) return
        if (session.accessToken().isNullOrBlank()) {
            signOut()
            return
        }
        paymentsLoading = true
        val panel = binding.panelPayments
        panel.paymentsProgress.visibility = View.VISIBLE
        panel.paymentsRetry.visibility = View.GONE
        panel.paymentsEmpty.visibility = View.GONE

        lifecycleScope.launch {
            try {
                val payments = withToken { api.payments(it) }
                if (isFinishing || isDestroyed) return@launch
                paymentsLoaded = true
                renderPayments(payments)
            } catch (e: Exception) {
                Timber.w(e, "Falha ao carregar pagamentos")
                handleAccountError(e, R.string.account_payments_error)
                if (!isFinishing) panel.paymentsRetry.visibility = View.VISIBLE
            } finally {
                paymentsLoading = false
                if (!isFinishing) panel.paymentsProgress.visibility = View.GONE
            }
        }
    }

    private fun renderPayments(payments: List<EftvApi.PaymentHistory>) {
        val panel = binding.panelPayments
        panel.paymentsList.removeAllViews()
        if (payments.isEmpty()) {
            panel.paymentsEmpty.visibility = View.VISIBLE
            panel.paymentsList.visibility = View.GONE
            return
        }
        panel.paymentsEmpty.visibility = View.GONE
        panel.paymentsList.visibility = View.VISIBLE
        payments.forEach { panel.paymentsList.addView(buildPaymentRow(it)) }
    }

    private fun buildPaymentRow(payment: EftvApi.PaymentHistory): View {
        val density = resources.displayMetrics.density
        val card = MaterialCardView(this).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { bottomMargin = (10 * density).toInt() }
            radius = 14 * density
            cardElevation = 0f
            setCardBackgroundColor(
                ContextCompat.getColor(this@AccountActivity, R.color.surface_container),
            )
        }
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(
                (16 * density).toInt(),
                (14 * density).toInt(),
                (16 * density).toInt(),
                (14 * density).toInt(),
            )
        }
        val info = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val title = TextView(this).apply {
            text = paymentMethodLabel(payment.paymentMethod)
            setTextColor(ContextCompat.getColor(this@AccountActivity, R.color.on_background))
            textSize = 15f
            setTypeface(typeface, Typeface.BOLD)
        }
        val meta = TextView(this).apply {
            val whenText = formatDateTime(payment.paidAt ?: payment.createdAt).orEmpty()
            text = "$whenText • ${formatPrice(payment.amountCents, payment.currency)}"
            setTextColor(
                ContextCompat.getColor(this@AccountActivity, R.color.on_surface_variant),
            )
            textSize = 12f
        }
        info.addView(title)
        info.addView(meta)

        val status = TextView(this).apply {
            text = paymentStatusLabel(payment.status)
            setTextColor(paymentStatusColor(payment.status))
            textSize = 12f
            gravity = Gravity.END
        }
        row.addView(info)
        row.addView(status)
        card.addView(row)
        return card
    }

    private fun paymentMethodLabel(method: String?): String = when (method?.lowercase()) {
        "pix" -> getString(R.string.account_payment_method_pix)
        "credit_card", "credit" -> getString(R.string.account_payment_method_card)
        "boleto" -> getString(R.string.account_payment_method_boleto)
        "saldo_mp" -> getString(R.string.account_payment_method_balance)
        null, "" -> getString(R.string.account_payment_method_other)
        else -> method.orEmpty().replaceFirstChar { it.uppercase() }
    }

    private fun paymentStatusLabel(status: String): String = when (status.lowercase()) {
        "approved" -> getString(R.string.account_payment_status_approved)
        "pending" -> getString(R.string.account_payment_status_pending)
        "rejected" -> getString(R.string.account_payment_status_rejected)
        "refunded" -> getString(R.string.account_payment_status_refunded)
        "cancelled" -> getString(R.string.account_payment_status_cancelled)
        else -> status.replaceFirstChar { it.uppercase() }
    }

    private fun paymentStatusColor(status: String): Int = when (status.lowercase()) {
        "approved" -> ContextCompat.getColor(this, R.color.success)
        "pending", "refunded" -> ContextCompat.getColor(this, R.color.warning)
        "rejected", "cancelled" -> ContextCompat.getColor(this, R.color.error)
        else -> ContextCompat.getColor(this, R.color.on_surface_variant)
    }

    private fun formatPrice(cents: Int, currency: String): String {
        val locale = if (currency.equals("BRL", ignoreCase = true)) {
            Locale("pt", "BR")
        } else {
            Locale.getDefault()
        }
        return NumberFormat.getCurrencyInstance(locale).format(cents / 100.0)
    }

    // ------------------------------------------------------------------
    // Dispositivos
    // ------------------------------------------------------------------

    private fun loadDevices() {
        if (devicesLoading) return
        if (session.accessToken().isNullOrBlank()) {
            signOut()
            return
        }
        devicesLoading = true
        val panel = binding.panelDevices
        panel.devicesProgress.visibility = View.VISIBLE
        panel.devicesRetry.visibility = View.GONE
        panel.devicesEmpty.visibility = View.GONE

        lifecycleScope.launch {
            try {
                val access = withToken { api.deviceAccess(it) }
                if (isFinishing || isDestroyed) return@launch
                devicesLoaded = true
                renderDevices(access)
            } catch (e: Exception) {
                Timber.w(e, "Falha ao carregar dispositivos")
                handleAccountError(e, R.string.account_devices_error)
                if (!isFinishing) panel.devicesRetry.visibility = View.VISIBLE
            } finally {
                devicesLoading = false
                if (!isFinishing) panel.devicesProgress.visibility = View.GONE
            }
        }
    }

    private fun renderDevices(access: EftvApi.DeviceAccess) {
        val panel = binding.panelDevices
        panel.devicesLimit.text = getString(
            R.string.account_devices_limit,
            access.bound,
            access.limit,
        )
        panel.devicesList.removeAllViews()

        if (access.devices.isEmpty()) {
            panel.devicesEmpty.visibility = View.VISIBLE
            panel.devicesList.visibility = View.GONE
        } else {
            panel.devicesEmpty.visibility = View.GONE
            panel.devicesList.visibility = View.VISIBLE
            access.devices.forEach { panel.devicesList.addView(buildDeviceRow(it)) }
        }

        panel.revokeCurrentButton.isEnabled = access.devices.any { it.current }
        panel.revokeAllButton.isEnabled = access.bound > 0
    }

    private fun buildDeviceRow(device: EftvApi.DeviceBinding): View {
        val density = resources.displayMetrics.density
        val card = MaterialCardView(this).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { bottomMargin = (10 * density).toInt() }
            radius = 14 * density
            cardElevation = 0f
            setCardBackgroundColor(
                ContextCompat.getColor(this@AccountActivity, R.color.surface_container),
            )
        }
        val content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(
                (16 * density).toInt(),
                (14 * density).toInt(),
                (16 * density).toInt(),
                (14 * density).toInt(),
            )
        }
        val title = TextView(this).apply {
            text = device.deviceName ?: getString(R.string.device_unnamed)
            setTextColor(ContextCompat.getColor(this@AccountActivity, R.color.on_background))
            textSize = 15f
            setTypeface(typeface, Typeface.BOLD)
        }
        content.addView(title)

        if (device.current) {
            content.addView(
                TextView(this).apply {
                    text = getString(R.string.account_devices_current)
                    setTextColor(ContextCompat.getColor(this@AccountActivity, R.color.primary))
                    textSize = 12f
                },
            )
        }
        formatDateTime(device.lastSeenAt)?.let { seen ->
            content.addView(
                TextView(this).apply {
                    text = getString(R.string.account_devices_last_seen, seen)
                    setTextColor(
                        ContextCompat.getColor(
                            this@AccountActivity,
                            R.color.on_surface_variant,
                        ),
                    )
                    textSize = 12f
                },
            )
        }
        formatDate(device.boundAt)?.let { bound ->
            content.addView(
                TextView(this).apply {
                    text = getString(R.string.account_devices_bound, bound)
                    setTextColor(
                        ContextCompat.getColor(
                            this@AccountActivity,
                            R.color.on_surface_variant,
                        ),
                    )
                    textSize = 12f
                },
            )
        }
        card.addView(content)
        return card
    }

    private fun confirmRevokeCurrent() {
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.account_devices_revoke_current_title)
            .setMessage(R.string.account_devices_revoke_current_message)
            .setPositiveButton(R.string.account_devices_revoke_current) { _, _ ->
                revokeCurrentDevice()
            }
            .setNegativeButton(R.string.back, null)
            .show()
    }

    private fun revokeCurrentDevice() {
        setBusy(true)
        lifecycleScope.launch {
            try {
                withToken { api.revokeDevice(it) }
                Toast.makeText(
                    this@AccountActivity,
                    R.string.account_devices_revoked,
                    Toast.LENGTH_LONG,
                ).show()
                devicesLoaded = false
                loadDevices()
            } catch (e: Exception) {
                Timber.w(e, "Falha ao desvincular o aparelho")
                handleAccountError(e, R.string.account_devices_error)
            } finally {
                setBusy(false)
            }
        }
    }

    private fun confirmRevokeAll() {
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.account_devices_revoke_all_title)
            .setMessage(R.string.account_devices_revoke_all_message)
            .setPositiveButton(R.string.account_devices_revoke_all) { _, _ ->
                revokeAllDevices()
            }
            .setNegativeButton(R.string.back, null)
            .show()
    }

    private fun revokeAllDevices() {
        setBusy(true)
        lifecycleScope.launch {
            try {
                withToken { api.revokeAllDevices(it) }
                Toast.makeText(
                    this@AccountActivity,
                    R.string.account_devices_revoked_all,
                    Toast.LENGTH_LONG,
                ).show()
                devicesLoaded = false
                loadDevices()
            } catch (e: Exception) {
                Timber.w(e, "Falha ao liberar os aparelhos")
                handleAccountError(e, R.string.account_devices_error)
            } finally {
                setBusy(false)
            }
        }
    }

    // ------------------------------------------------------------------
    // Token, datas e erros
    // ------------------------------------------------------------------

    private suspend fun <T> withToken(block: suspend (String) -> T): T {
        var token = session.accessToken()
            ?: throw EftvApi.ApiException(401, getString(R.string.account_error_session))
        if (session.isAccessTokenExpired()) {
            if (!refreshToken()) {
                throw EftvApi.ApiException(401, getString(R.string.account_error_session))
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
            Timber.w(e, "Falha ao renovar a sessao da conta")
            false
        }
    }

    private fun handleAccountError(e: Exception, fallbackRes: Int) {
        if (e is EftvApi.ApiException && e.statusCode == 401) {
            signOut()
            return
        }
        val detail = (e as? EftvApi.ApiException)?.detail?.takeIf { it.isNotBlank() }
        val message = detail ?: getString(fallbackRes)
        if (!isFinishing && !isDestroyed) {
            Toast.makeText(this, message, Toast.LENGTH_LONG).show()
        }
    }

    private fun setBusy(busy: Boolean) {
        busyCount = (busyCount + if (busy) 1 else -1).coerceAtLeast(0)
        binding.progress.visibility = if (busyCount > 0) View.VISIBLE else View.GONE
    }

    /** Formata a data ISO do backend (UTC) no padrao brasileiro. */
    private fun formatDate(iso: String?): String? {
        val date = parseIso(iso) ?: return null
        return DateFormat.getDateInstance(DateFormat.MEDIUM, Locale("pt", "BR")).format(date)
    }

    /** Formata data e hora (usado em pagamentos e ultimo acesso). */
    private fun formatDateTime(iso: String?): String? {
        val date = parseIso(iso) ?: return null
        return SimpleDateFormat("dd/MM/yyyy HH:mm", Locale("pt", "BR")).format(date)
    }

    private fun parseIso(iso: String?): Date? {
        if (iso.isNullOrBlank()) return null
        val match = Regex("""(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})""")
            .find(iso) ?: return null
        return try {
            val parser = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US).apply {
                timeZone = TimeZone.getTimeZone("UTC")
            }
            parser.parse(match.value)
        } catch (e: Exception) {
            null
        }
    }

    companion object {
        const val EXTRA_TAB = "account_tab"
        const val TAB_SUBSCRIPTION = 0
        const val TAB_PROFILE = 1
        const val TAB_PAYMENTS = 2
        const val TAB_DEVICES = 3

        /** QR na TV: consulta a cada 5 s por ate 10 min. */
        private const val QR_POLL_INTERVAL_MS = 5_000L
        private const val QR_POLL_TIMEOUT_MS = 10 * 60 * 1000L
    }
}
