package com.eftv.android

import android.content.ActivityNotFoundException
import android.content.Intent
import android.graphics.Color
import android.media.AudioManager
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.TypedValue
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import android.widget.ArrayAdapter
import android.widget.Spinner
import android.widget.Toast
import android.widget.AdapterView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.lifecycleScope
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.Tracks
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.ui.TrackSelectionDialogBuilder
import com.eftv.android.data.CatalogStore
import com.eftv.android.data.ChannelKind
import com.eftv.android.data.DeviceIdentity
import com.eftv.android.data.LocalServer
import com.eftv.android.data.LogUtils
import com.eftv.android.data.NetworkInfo
import com.eftv.android.data.AppScope
import com.eftv.android.data.PlaybackSupport
import com.eftv.android.data.SessionStore
import com.eftv.android.data.SubtitleStyle
import com.eftv.android.data.api.EftvApi
import com.eftv.android.databinding.ActivityPlayerBinding
import com.eftv.android.databinding.DialogSubtitleStyleBinding
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.slider.Slider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import timber.log.Timber
import java.util.concurrent.TimeUnit

/**
 * Player de um canal. Como transmissao ao vivo de IPTV costuma ser encerrada
 * pelo servidor depois de alguns segundos (ou sofrer queda de rede), o player
 * se reconecta sozinho e volta para o ponto ao vivo, sem parar no fim do stream.
 *
 * Para conteudo sob demanda (VOD) exibe progresso: quantos minutos ja assistiu
 * e quantos faltam, estilo Netflix/Amazon Prime.
 *
 * Ao iniciar a reproducao, o nome do canal e o badge "AO VIVO" somem automaticamente
 * depois de alguns segundos para nao atrapalhar a visao do conteúdo.
 */
class PlayerActivity : AppCompatActivity() {

    private lateinit var binding: ActivityPlayerBinding
    private var player: ExoPlayer? = null

    private lateinit var streamUrl: String
    private var channelName: String = ""
    private var channelLogo: String = ""
    private var userAgent: String = PlaylistConfig.USER_AGENT
    private var referer: String? = null
    private var channelKind: ChannelKind = ChannelKind.LIVE

    /** Posicao salva para retomar um filme/serie. */
    private var savedPositionMs = 0L
    private var resumeApplied = false
    private var lastProgressSaveAt = 0L

    private val catalog by lazy { CatalogStore.get(this) }

    /** Sessao do assinante e API central (limite de telas e progresso). */
    private val session by lazy { SessionStore(this) }
    private val device by lazy { DeviceIdentity(this) }
    private val api by lazy { EftvApi(deviceId = device.id, deviceName = device.name) }

    /** Sessao de stream aberta no servidor: mantem a vaga desta tela. */
    private var streamSessionId: String? = null
    private var heartbeatJob: Job? = null
    private var prepareJob: Job? = null
    private var lastPlaybackReportAt = 0L
    private var limitDialogShown = false

    /** Servidor recusou a assinatura: o video foi interrompido. */
    private var accessBlocked = false

    /** Se o conteudo atual e ao vivo (true) ou sob demanda (false). */
    private var isLive = false

    private val handler = Handler(Looper.getMainLooper())
    private var reconnectAttempt = 0
    private var reconnectPending = false
    private var lastReadyAt = 0L
    private var lastErrorDetail: String? = null
    private var stopped = false
    private var softRecoveryAttempts = 0

    /**
     * Fonte da tentativa atual: true usa o proxy local (DoH), false vai
     * direto ao provedor. O fallback alterna uma vez quando a fonte falha.
     */
    private var useProxy = false
    private var sourceFallbackTried = false

    /** MIME forcado quando o container real nao bate com a extensao da URL. */
    private var mimeOverride: String? = null
    private var containerFallbackTried = false

    /** Codec sem suporte no aparelho: nao adianta ficar reconectando. */
    private var fatalPlaybackError = false

    /** Evita repetir o aviso de formato ao voltar do player externo. */
    private var unsupportedDialogShown = false

    /** Job/Callback para atualizar o progresso do VOD periodicamente. */
    private var vodProgressCallback: Runnable? = null

    /** Callback para esconder o overlay (nome, badges, controles) apos o delay. */
    private var hideOverlayCallback: Runnable? = null

    /** Se o overlay (topBar + bottomControls) esta visível no momento. */
    private var overlayVisible = false

    /** Evita que a barra de progresso "pule" enquanto o usuario arrasta. */
    private var userSeeking = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityPlayerBinding.inflate(layoutInflater)
        setContentView(binding.root)

        streamUrl = intent.getStringExtra(EXTRA_URL) ?: run {
            finish()
            return
        }
        channelName = intent.getStringExtra(EXTRA_NAME).orEmpty()
        channelLogo = intent.getStringExtra(EXTRA_LOGO).orEmpty()
        userAgent = intent.getStringExtra(EXTRA_USER_AGENT) ?: PlaylistConfig.USER_AGENT
        referer = intent.getStringExtra(EXTRA_REFERER)
        channelKind = intent.getStringExtra(EXTRA_KIND)
            ?.let { runCatching { ChannelKind.valueOf(it) }.getOrNull() }
            ?: ChannelKind.LIVE

        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        volumeControlStream = AudioManager.STREAM_MUSIC
        hideSystemBars()

        binding.playerChannelName.text = channelName
        if (channelName.isBlank()) binding.playerChannelName.visibility = View.GONE
        binding.closeButton.setOnClickListener { finish() }
        binding.retryButton.setOnClickListener { startPlayback() }
        binding.backButton.setOnClickListener { finish() }
        binding.btnExternal.setOnClickListener { openExternalPlayer() }

        // Inicialmente o progresso VOD fica escondido
        binding.vodProgressText.visibility = View.GONE

        // Toque na tela alterna a visibilidade do overlay (topBar + controles)
        binding.touchLayer.setOnClickListener { toggleOverlay() }

        binding.btnPlayPause.setOnClickListener { togglePlayPause() }
        binding.btnRewind.setOnClickListener { seekBy(-SEEK_STEP_MS) }
        binding.btnForward.setOnClickListener { seekBy(SEEK_STEP_MS) }
        // Faixas do stream: idioma do audio (dual-audio) e qualidade do video.
        binding.btnAudio.setOnClickListener {
            showTrackSelectionDialog(
                C.TRACK_TYPE_AUDIO,
                R.string.player_audio,
                R.string.player_no_audio_options,
            )
        }
        binding.btnSubtitle.setOnClickListener { showSubtitleDialog() }
        binding.btnQuality.setOnClickListener {
            showTrackSelectionDialog(
                C.TRACK_TYPE_VIDEO,
                R.string.player_quality,
                R.string.player_no_quality_options,
            )
        }

        // Barra de progresso: procura ao soltar o dedo (estilo Netflix/Prime)
        binding.progressSlider.addOnSliderTouchListener(object : Slider.OnSliderTouchListener {
            override fun onStartTrackingTouch(slider: Slider) {
                userSeeking = true
            }

            override fun onStopTrackingTouch(slider: Slider) {
                userSeeking = false
                val current = player ?: return
                val duration = current.duration
                if (duration > 0) {
                    current.seekTo((slider.value / 100f * duration).toLong())
                }
                updatePlaybackUi()
                scheduleHideOverlay()
            }
        })
    }

    override fun onStart() {
        super.onStart()
        stopped = false
        if (::binding.isInitialized && this::streamUrl.isInitialized && !isFinishing && !isDestroyed) {
            // Registra a tela no servidor antes de tocar: e o que aplica o
            // limite de 1 stream do plano.
            startStreamSession()
            // Sempre (re)comeca do ponto ao vivo ao abrir/voltar para a tela.
            startPlayback()
        }
    }

    override fun onPause() {
        super.onPause()
        // Pausa o player quando sai da tela ou coloca o app em background.
        // Isso evita que o audio/video continue rodando e trave o app.
        player?.let { current ->
            current.playWhenReady = false
        }
    }

    override fun onStop() {
        super.onStop()
        stopped = true
        stopStreamSession()
        releasePlayer()
    }

    // ------------------------------------------------------------------
    // Player
    // ------------------------------------------------------------------

    private fun startPlayback() {
        // Nao inicia playback se a activity ja esta sendo encerrada.
        if (isFinishing || isDestroyed) return

        reconnectAttempt = 0
        softRecoveryAttempts = 0
        lastReadyAt = 0L
        lastErrorDetail = null
        isLive = channelKind == ChannelKind.LIVE
        lastProgressSaveAt = 0L
        sourceFallbackTried = false
        containerFallbackTried = false
        mimeOverride = null
        fatalPlaybackError = false
        hideError()
        hideReconnecting()
        cancelVodProgress()
        cancelHideOverlay()

        // Em dados moveis a operadora pode nao resolver o DNS do provedor (ou
        // devolver um IP de bloqueio). Espera o proxy local, que resolve via
        // DNS-over-HTTPS, antes de montar o player. Se ele nao responder, abre
        // direto (no Wi-Fi isso continua funcionando normalmente).
        prepareJob?.cancel()
        prepareJob = lifecycleScope.launch {
            if (!LocalServer.waitUntilReady(timeoutMs = 6_000)) {
                Timber.w("Servidor local nao respondeu; abrindo stream direto")
            }
            if (isFinishing || isDestroyed) return@launch

            val network = NetworkInfo.label(this@PlayerActivity)
            val proxyDisponivel = LocalServer.isServerReady() &&
                LocalServer.playbackUrl(streamUrl) != streamUrl
            // No Wi-Fi o acesso direto e mais rapido; no celular o proxy
            // resolve o DNS bloqueado. Se a fonte escolhida falhar, o erro
            // alterna para a outra automaticamente.
            useProxy = proxyDisponivel && PlaybackSupport.preferProxy(network)

            if (!unsupportedDialogShown && formatoProvavelmenteIncompativel()) {
                unsupportedDialogShown = true
                showUnsupportedFormatDialog()
            } else {
                preparePlayer()
            }
        }
    }

    /** Formatos que o player interno nao abre ou protocolos sem suporte. */
    private fun formatoProvavelmenteIncompativel(): Boolean =
        PlaybackSupport.isUnsupportedContainer(streamUrl) ||
            PlaybackSupport.isUnsupportedProtocol(streamUrl)

    @androidx.annotation.OptIn(UnstableApi::class)
    private fun preparePlayer() {
        releasePlayer()

        if (channelKind != ChannelKind.LIVE) {
            savedPositionMs = runCatching { catalog.progress(streamUrl)?.positionMs ?: 0L }
                .getOrDefault(0L)
            resumeApplied = false
        }

        val httpFactory = DefaultHttpDataSource.Factory()
            .setUserAgent(userAgent)
            .setConnectTimeoutMs(15_000)
            .setReadTimeoutMs(20_000)
            .setAllowCrossProtocolRedirects(true)

        referer?.takeIf { it.isNotBlank() }?.let { value ->
            httpFactory.setDefaultRequestProperties(mapOf("Referer" to value))
        }

        val loadControl = DefaultLoadControl.Builder()
            // Buffer folgado: absorve oscilacao de rede sem parar a imagem.
            .setBufferDurationsMs(
                MIN_BUFFER_MS,
                MAX_BUFFER_MS,
                BUFFER_FOR_PLAYBACK_MS,
                BUFFER_FOR_PLAYBACK_AFTER_REBUFFER_MS,
            )
            .setPrioritizeTimeOverSizeThresholds(true)
            .build()

        val mediaSourceFactory = DefaultMediaSourceFactory(this)
            .setDataSourceFactory(httpFactory)
            // Mais tentativas internas antes de reportar erro ao player.
            .setLoadErrorHandlingPolicy(DefaultLoadErrorHandlingPolicy(MAX_LOAD_RETRIES))

        // Se o decoder de hardware do aparelho falhar (comum em TV boxes e
        // celulares antigos), o ExoPlayer tenta um decoder de software antes
        // de desistir. Sem isso a tela ficava preta sem explicacao.
        val renderersFactory = DefaultRenderersFactory(this)
            .setEnableDecoderFallback(true)

        val exoPlayer = ExoPlayer.Builder(this, renderersFactory)
            .setMediaSourceFactory(mediaSourceFactory)
            .setLoadControl(loadControl)
            .build()

        exoPlayer.setAudioAttributes(AudioAttributes.DEFAULT, /* handleAudioFocus = */ true)
        exoPlayer.setHandleAudioBecomingNoisy(true)

        val metadata = MediaMetadata.Builder()
            .setTitle(channelName)
            .apply {
                if (channelLogo.isNotBlank()) {
                    // Wi-Fi usa a URL direta (mesmo caminho de antes); nos
                    // dados moveis o proxy local resolve o DNS do provedor.
                    val artwork = if (
                        NetworkInfo.label(this@PlayerActivity) == "movel" &&
                        LocalServer.isServerReady()
                    ) {
                        LocalServer.artworkProxyUrl(channelLogo)
                    } else {
                        channelLogo
                    }
                    setArtworkUri(Uri.parse(artwork))
                }
            }
            .build()

        // Em dados móveis a operadora pode não resolver o DNS do provedor (ou
        // devolver um IP de bloqueio). O proxy local resolve via DNS over HTTPS
        // e repassa o stream, então o canal abre em qualquer rede. No Wi-Fi o
        // acesso direto e mais rapido; se a fonte escolhida falhar, o erro
        // alterna para a outra.
        val proxyUrl = LocalServer.playbackUrl(streamUrl)
        val proxyDisponivel = proxyUrl != streamUrl
        if (useProxy && !proxyDisponivel) {
            Timber.w("Proxy local indisponivel no momento; usando a URL direta")
            useProxy = false
        }
        val mediaUrl = if (useProxy) proxyUrl else streamUrl
        val viaProxy = mediaUrl != streamUrl

        // O proxy entrega uma URL sem extensao. Sem MIME explicito o ExoPlayer
        // trata HLS como arquivo progressivo e a tela fica preta.
        val mime = mimeOverride ?: PlaybackSupport.mimeType(streamUrl)
        val rede = NetworkInfo.label(this)
        Timber.i(
            "Player: rede=%s proxy=%s mime=%s url=%s",
            rede,
            viaProxy,
            mime ?: "auto",
            LogUtils.redactUrl(streamUrl),
        )

        exoPlayer.addListener(object : Player.Listener {
            override fun onPlayerError(error: PlaybackException) {
                if (stopped || isFinishing || isDestroyed) return
                Timber.e(
                    "Erro ao reproduzir %s: %s",
                    LogUtils.redactUrl(streamUrl),
                    LogUtils.redactThrowable(error),
                )
                lastErrorDetail = describePlaybackError(error)
                reportPlaybackFailure(error, viaProxy, mime)

                // Codec/decoder do aparelho nao melhora com reconexao: mostra
                // o motivo e oferece um player externo.
                if (PlaybackSupport.isDecoderError(error.errorCode)) {
                    fatalPlaybackError = true
                    showError(lastErrorDetail ?: getString(R.string.player_error_title))
                    return
                }

                // Falha de rede depois de o canal ja estar tocando costuma ser
                // passageira: religa no mesmo player sem piscar a tela.
                if (shouldRecoverInPlace(error)) {
                    softRecoveryAttempts++
                    Timber.i("Recuperacao suave (%d)", softRecoveryAttempts)
                    resumeFromDefaultPosition()
                    return
                }

                // Container/manifesto ou rede: antes de insistir no mesmo
                // caminho, tenta HLS e depois a outra fonte (proxy <-> direto).
                if (tryPlaybackFallback(error)) return

                scheduleReconnect()
            }

            override fun onPlaybackStateChanged(playbackState: Int) {
                when (playbackState) {
                    Player.STATE_IDLE -> {
                        // Aguardando prepare/reconexao; nada a fazer aqui.
                    }

                    Player.STATE_BUFFERING -> {
                        // Travadinha momentanea: o proprio ExoPlayer reabastece.
                        Timber.d("Buffering em %d ms", player?.bufferedPosition)
                    }

                    Player.STATE_READY -> {
                        resetBackoffIfStable()
                        lastReadyAt = SystemClock.elapsedRealtime()
                        hideError()
                        hideReconnecting()

                        // Detecta se e ao vivo ou sob demanda. O tipo vindo
                        // do catalogo tem prioridade para canais ao vivo.
                        isLive = channelKind == ChannelKind.LIVE ||
                            exoPlayer.isCurrentMediaItemLive
                        updateLiveBadge()

                        if (!isLive && !resumeApplied) {
                            val duration = exoPlayer.duration
                            if (duration > 0) {
                                if (savedPositionMs > RESUME_MIN_MS &&
                                    savedPositionMs < duration - RESUME_END_GUARD_MS
                                ) {
                                    exoPlayer.seekTo(savedPositionMs)
                                }
                                resumeApplied = true
                                savedPositionMs = 0L
                            }
                        }

                        // Para TODOS os conteudos (ao vivo e VOD): mostra o overlay
                        // por 3 segundos, depois esconde para ficar so o conteudo
                        binding.playerChannelName.visibility = View.VISIBLE
                        binding.liveBadge.visibility = if (isLive) View.VISIBLE else View.GONE
                        updateQualityBadge()

                        // Atualiza os controles de acordo com o tipo de conteudo
                        startUiUpdates()
                        updatePlaybackUi()

                        // Mostra o overlay (topBar + controles) e agenda o escondimento apos 3s
                        showOverlay()
                        scheduleHideOverlay()
                    }

                    Player.STATE_ENDED -> {
                        if (channelKind == ChannelKind.LIVE || isLive) {
                            // Muitos servidores IPTV fecham o stream depois de N segundos.
                            lastErrorDetail = getString(R.string.stream_ended_by_server)
                            // Retoma sem recriar o player (evita o recarregamento visivel).
                            resumeFromDefaultPosition()
                        } else {
                            // VOD: salva (ou limpa, se chegou ao fim) e para.
                            val duration = exoPlayer.duration
                            val position = exoPlayer.currentPosition
                            if (duration > 0 && duration - position <= RESUME_END_GUARD_MS) {
                                persistProgress(position, duration, clear = true)
                            } else {
                                persistProgress(position, duration)
                            }
                            updatePlaybackUi()
                            showOverlay()
                            scheduleHideOverlay()
                        }
                    }
                }
            }

            override fun onTimelineChanged(timeline: Timeline, reason: Int) {
                updateLiveBadge()
            }

            override fun onTracksChanged(tracks: Tracks) {
                // Faixas chegam depois do READY: o badge de qualidade passa a
                // mostrar a resolucao real em vez do "HD" fixo.
                updateQualityBadge(tracks)
            }
        })

        binding.playerView.player = exoPlayer
        // Aplica tamanho/cor/fundo/contorno escolhidos para as legendas.
        SubtitleStyle.load(this).applyTo(binding.playerView)
        val mediaItem = MediaItem.Builder()
            .setUri(mediaUrl)
            .setMediaMetadata(metadata)
            .setLiveConfiguration(
                MediaItem.LiveConfiguration.Builder()
                    .setTargetOffsetMs(LIVE_TARGET_OFFSET_MS)
                    .build()
            )
            .apply { mime?.let { setMimeType(it) } }
            .build()
        exoPlayer.setMediaItem(mediaItem)
        exoPlayer.prepare()
        exoPlayer.playWhenReady = true
        player = exoPlayer
        updateLiveBadge()
    }

    private fun updateLiveBadge() {
        binding.liveBadge.visibility =
            if (isLive || player?.isCurrentMediaItemLive == true) View.VISIBLE else View.GONE
    }

    /**
     * Badge de qualidade com a resolução real do vídeo em reprodução
     * ("1080p", "720p") em vez do "HD" fixo. Sem vídeo (rádio) o badge some.
     */
    private fun updateQualityBadge(tracks: Tracks? = player?.currentTracks) {
        val videoGroup = tracks?.groups
            ?.firstOrNull { it.type == C.TRACK_TYPE_VIDEO && it.isSelected }

        if (videoGroup == null) {
            binding.qualityBadgePlayer.visibility = View.GONE
            return
        }

        var height = 0
        for (index in 0 until videoGroup.length) {
            if (videoGroup.isTrackSelected(index)) {
                height = videoGroup.getTrackFormat(index).height
                break
            }
        }

        binding.qualityBadgePlayer.visibility = View.VISIBLE
        binding.qualityBadgePlayer.text = if (height > 0) "${height}p" else "HD"
    }

    /**
     * Abre o seletor de faixas do stream: idioma do áudio (dual-audio) e
     * qualidade do vídeo. Muitos canais IPTV trazem mais de um áudio e várias
     * resoluções, e sem isto o assinante fica preso ao que o servidor escolhe.
     *
     * O diálogo é o padrão do Media3 (o mesmo das configurações do ExoPlayer):
     * ele lista cada faixa com nome legível e devolve o que foi marcado.
     */
    @androidx.annotation.OptIn(UnstableApi::class)
    private fun showTrackSelectionDialog(
        trackType: Int,
        titleRes: Int,
        emptyMessageRes: Int,
    ) {
        val current = player ?: return
        val groups = current.currentTracks.groups.filter {
            it.type == trackType && it.length > 0 && it.isSupported
        }

        // Em HLS as qualidades todas cabem em um grupo só, entao o aviso
        // olha a soma das faixas e nao a quantidade de grupos.
        val trackCount = groups.sumOf { it.length }
        if (trackCount <= 1) {
            Toast.makeText(this, emptyMessageRes, Toast.LENGTH_SHORT).show()
            return
        }

        val builder = TrackSelectionDialogBuilder(
            this,
            getString(titleRes),
            groups,
        ) { _, overrides ->
            // Mesmo caminho do construtor oficial do Media3: zera as faixas
            // do tipo e grava só o que o assinante marcou.
            if (current.isCommandAvailable(Player.COMMAND_SET_TRACK_SELECTION_PARAMETERS)) {
                val parameters = current.trackSelectionParameters.buildUpon()
                    .setTrackTypeDisabled(trackType, false)
                    .clearOverridesOfType(trackType)
                overrides.values.forEach { parameters.addOverride(it) }
                current.trackSelectionParameters = parameters.build()
                updateQualityBadge()
            }
        }
        builder
            .setShowDisableOption(false)
            .setAllowMultipleOverrides(false)
            // Uma qualidade por vez: o assinante escolhe e o stream trava
            // nela, em vez de o Adaptive abarotar entre resoluções.
            .setAllowAdaptiveSelections(false)
            .setOverrides(current.trackSelectionParameters.overrides)
            .build()
            .show()
    }

    /**
     * Seletor de legendas: lista as faixas de texto do stream, permite
     * desligar e abre o ajuste de aparência. Diferente do áudio/vídeo, a
     * legenda precisa de uma opção explícita "Desligadas" e do estilo.
     */
    private fun showSubtitleDialog() {
        val current = player ?: return
        val choices = ArrayList<SubtitleChoice>()

        current.currentTracks.groups.forEach { group ->
            if (group.type != C.TRACK_TYPE_TEXT || !group.isSupported) return@forEach
            for (index in 0 until group.length) {
                val format = group.getTrackFormat(index)
                val label = format.label?.takeIf { it.isNotBlank() }
                    ?: format.language?.takeIf { it.isNotBlank() }
                    ?: getString(R.string.player_subtitle_track, choices.size + 1)
                choices.add(SubtitleChoice(group, index, label))
            }
        }

        val labels = ArrayList<String>(choices.size + 1)
        labels.add(getString(R.string.player_subtitle_off))
        choices.forEach { labels.add(it.label) }
        val selected = choices.indexOfFirst { it.group.isTrackSelected(it.index) }
        val checked = if (selected >= 0) selected + 1 else 0

        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.player_subtitles)
            .setSingleChoiceItems(labels.toTypedArray(), checked) { dialog, which ->
                if (which == 0) {
                    disableSubtitles()
                } else {
                    applySubtitle(choices[which - 1])
                }
                dialog.dismiss()
            }
            .setNeutralButton(R.string.player_subtitle_style) { _, _ ->
                showSubtitleStyleDialog()
            }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
    }

    /** Liga só a faixa de legenda escolhida. */
    private fun applySubtitle(choice: SubtitleChoice) {
        val current = player ?: return
        if (!current.isCommandAvailable(Player.COMMAND_SET_TRACK_SELECTION_PARAMETERS)) return
        val parameters = current.trackSelectionParameters.buildUpon()
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
            .clearOverridesOfType(C.TRACK_TYPE_TEXT)
        parameters.addOverride(
            TrackSelectionOverride(choice.group.mediaTrackGroup, choice.index),
        )
        current.trackSelectionParameters = parameters.build()
    }

    /** Desliga todas as legendas do stream. */
    private fun disableSubtitles() {
        val current = player ?: return
        if (!current.isCommandAvailable(Player.COMMAND_SET_TRACK_SELECTION_PARAMETERS)) return
        val parameters = current.trackSelectionParameters.buildUpon()
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
            .clearOverridesOfType(C.TRACK_TYPE_TEXT)
        current.trackSelectionParameters = parameters.build()
    }

    /**
     * Ajuste de aparência da legenda com prévia ao vivo. As escolhas ficam
     * salvas no aparelho e são reaplicadas em todos os streams.
     */
    private fun showSubtitleStyleDialog() {
        val dialogBinding = DialogSubtitleStyleBinding.inflate(layoutInflater)
        val atual = SubtitleStyle.load(this)
        val cores = resources.getStringArray(R.array.subtitle_color_values)
        val fundos = resources.getStringArray(R.array.subtitle_background_values)
        val bordas = resources.getStringArray(R.array.subtitle_edge_values)

        fun configurarSpinner(
            spinner: Spinner,
            entradas: Int,
            valores: Array<String>,
            selecionado: String,
        ) {
            val adapter = ArrayAdapter.createFromResource(
                this,
                entradas,
                android.R.layout.simple_spinner_item,
            )
            adapter.setDropDownViewResource(android.R.layout.simple_spinner_dropdown_item)
            spinner.adapter = adapter
            spinner.setSelection(valores.indexOf(selecionado).coerceAtLeast(0))
        }

        configurarSpinner(
            dialogBinding.subtitleStyleColor,
            R.array.subtitle_color_entries,
            cores,
            atual.colorKey,
        )
        configurarSpinner(
            dialogBinding.subtitleStyleBackground,
            R.array.subtitle_background_entries,
            fundos,
            atual.backgroundKey,
        )
        configurarSpinner(
            dialogBinding.subtitleStyleEdge,
            R.array.subtitle_edge_entries,
            bordas,
            atual.edgeKey,
        )
        dialogBinding.subtitleStyleSize.value =
            atual.sizeSp.coerceIn(SubtitleStyle.MIN_SIZE_SP, SubtitleStyle.MAX_SIZE_SP).toFloat()

        fun estiloDoFormulario(): SubtitleStyle = SubtitleStyle(
            sizeSp = dialogBinding.subtitleStyleSize.value.toInt(),
            colorKey = cores.getOrElse(
                dialogBinding.subtitleStyleColor.selectedItemPosition,
            ) { "white" },
            backgroundKey = fundos.getOrElse(
                dialogBinding.subtitleStyleBackground.selectedItemPosition,
            ) { "translucent" },
            edgeKey = bordas.getOrElse(
                dialogBinding.subtitleStyleEdge.selectedItemPosition,
            ) { "outline" },
        )

        fun atualizarPreview() {
            val estilo = estiloDoFormulario()
            dialogBinding.subtitleStylePreview.apply {
                setTextSize(TypedValue.COMPLEX_UNIT_SP, estilo.sizeSp.toFloat())
                setTextColor(estilo.textColor)
                setBackgroundColor(estilo.backgroundColor)
                when (estilo.edgeKey) {
                    "none" -> setShadowLayer(0f, 0f, 0f, Color.TRANSPARENT)
                    "shadow" -> setShadowLayer(4f, 0f, 2f, Color.BLACK)
                    else -> setShadowLayer(2f, 0f, 0f, Color.BLACK)
                }
            }
        }

        dialogBinding.subtitleStyleSize.addOnChangeListener { _, _, _ ->
            atualizarPreview()
        }
        val listener = object : AdapterView.OnItemSelectedListener {
            override fun onItemSelected(
                parent: AdapterView<*>?,
                view: View?,
                position: Int,
                id: Long,
            ) = atualizarPreview()

            override fun onNothingSelected(parent: AdapterView<*>?) = Unit
        }
        dialogBinding.subtitleStyleColor.onItemSelectedListener = listener
        dialogBinding.subtitleStyleBackground.onItemSelectedListener = listener
        dialogBinding.subtitleStyleEdge.onItemSelectedListener = listener
        atualizarPreview()

        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.player_subtitle_style)
            .setView(dialogBinding.root)
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.profiles_save) { _, _ ->
                val estilo = estiloDoFormulario()
                estilo.save(this)
                estilo.applyTo(binding.playerView)
                Toast.makeText(
                    this,
                    R.string.player_subtitle_style_saved,
                    Toast.LENGTH_SHORT,
                ).show()
            }
            .show()
    }

    private data class SubtitleChoice(
        val group: Tracks.Group,
        val index: Int,
        val label: String,
    )

    /**
     * Inicia as atualizacoes periodicas da interface do player:
     * botao play/pause, barra de progresso e texto "Assistido/Restam" (VOD).
     */
    private fun startUiUpdates() {
        cancelVodProgress()
        vodProgressCallback = object : Runnable {
            override fun run() {
                updatePlaybackUi()
                if (!stopped && !isFinishing && !isDestroyed) {
                    handler.postDelayed(this, UI_TICK_MS)
                }
            }
        }
        handler.post(vodProgressCallback!!)
    }

    private fun cancelVodProgress() {
        vodProgressCallback?.let { handler.removeCallbacks(it) }
        vodProgressCallback = null
    }

    /**
     * Salva o progresso do VOD em segundo plano. Com clear = true remove o
     * progresso quando o filme/episodio chega ao fim.
     */
    private fun persistProgress(positionMs: Long, durationMs: Long, clear: Boolean = false) {
        if (channelKind == ChannelKind.LIVE || durationMs <= 0) return
        lifecycleScope.launch(Dispatchers.IO) {
            runCatching {
                if (clear) {
                    catalog.clearProgress(streamUrl)
                } else {
                    catalog.saveProgress(streamUrl, positionMs.coerceAtLeast(0), durationMs)
                }
            }
        }
    }

    /**
     * Salva o progresso de forma assincrona, em thread de fundo.
     *
     * Antes era gravado na thread principal: com o catalogo grande (centenas
     * de MB) essa escrita travava a interface e o Android mostrava "app nao
     * esta respondendo" quando o usuario fechava o filme.
     */
    private fun saveCurrentProgress() {
        val current = player ?: return
        if (channelKind == ChannelKind.LIVE) return
        val duration = current.duration
        if (duration <= 0) return
        val position = current.currentPosition.coerceAtLeast(0)
        val url = streamUrl
        // Escopo do aplicativo: a gravacao termina mesmo depois que a
        // Activity e destruida.
        AppScope.io.launch {
            runCatching {
                catalog.saveProgress(url, position, duration)
            }
        }
    }

    /** Atualiza botao play/pause e, para VOD, barra e tempos assistido/restante. */
    private fun updatePlaybackUi() {
        val current = player ?: return

        val playing = current.isPlaying
        binding.btnPlayPause.setImageResource(
            if (playing) R.drawable.ic_pause else R.drawable.ic_play,
        )
        binding.btnPlayPause.contentDescription =
            getString(if (playing) R.string.player_pause else R.string.player_play)

        // Ao vivo nao tem linha do tempo: mostra so play/pause.
        if (isLive) {
            binding.vodProgressText.visibility = View.GONE
            binding.positionText.visibility = View.GONE
            binding.durationText.visibility = View.GONE
            binding.progressSlider.visibility = View.GONE
            binding.btnRewind.visibility = View.GONE
            binding.btnForward.visibility = View.GONE
            return
        }

        binding.positionText.visibility = View.VISIBLE
        binding.durationText.visibility = View.VISIBLE
        binding.progressSlider.visibility = View.VISIBLE
        binding.btnRewind.visibility = View.VISIBLE
        binding.btnForward.visibility = View.VISIBLE

        val durationMs = current.duration
        val positionMs = current.currentPosition.coerceAtLeast(0)

        binding.positionText.text = formatClock(positionMs)

        if (durationMs <= 0) {
            binding.durationText.text = "--:--"
            binding.vodProgressText.text =
                "Assistido: ${formatTime(positionMs)} · Restam: --"
            binding.progressSlider.value = 0f
        } else {
            binding.durationText.text = formatClock(durationMs)
            if (!userSeeking) {
                binding.progressSlider.value =
                    (positionMs.toFloat() / durationMs * 100f).coerceIn(0f, 100f)
            }
            val remainingMs = (durationMs - positionMs).coerceAtLeast(0)
            binding.vodProgressText.text =
                "Assistido: ${formatTime(positionMs)} · Restam: ${formatTime(remainingMs)}"

            // Guarda a posicao a cada poucos segundos para retomar depois.
            val now = SystemClock.elapsedRealtime()
            if (now - lastProgressSaveAt >= PROGRESS_SAVE_INTERVAL_MS) {
                lastProgressSaveAt = now
                persistProgress(positionMs, durationMs)
            }
        }
        binding.vodProgressText.visibility = View.VISIBLE
    }

    /** Play/pause pelo botao central. */
    private fun togglePlayPause() {
        val current = player ?: return
        if (current.isPlaying) current.pause() else current.play()
        updatePlaybackUi()
        scheduleHideOverlay()
    }

    /** Avanca/retrocede (apenas VOD; ao vivo fica sempre no ponto ao vivo). */
    private fun seekBy(deltaMs: Long) {
        val current = player ?: return
        if (isLive) return

        val durationMs = current.duration
        var target = current.currentPosition + deltaMs
        if (target < 0) target = 0
        if (durationMs > 0 && target > durationMs) target = durationMs

        current.seekTo(target)
        updatePlaybackUi()
        scheduleHideOverlay()
    }

    /** Formata milissegundos como mm:ss ou hh:mm:ss (usado nos tempos do player). */
    private fun formatClock(ms: Long): String {
        val totalSeconds = TimeUnit.MILLISECONDS.toSeconds(ms.coerceAtLeast(0))
        val hours = totalSeconds / 3600
        val minutes = (totalSeconds % 3600) / 60
        val seconds = totalSeconds % 60
        return if (hours > 0) {
            "%d:%02d:%02d".format(hours, minutes, seconds)
        } else {
            "%02d:%02d".format(minutes, seconds)
        }
    }

    /** Formata milissegundos em "X min" ou "X:XX" se menor que 1 hora. */
    private fun formatTime(ms: Long): String {
        val totalSeconds = TimeUnit.MILLISECONDS.toSeconds(ms.coerceAtLeast(0))
        val minutes = totalSeconds / 60
        val seconds = totalSeconds % 60
        return if (minutes >= 60) {
            val hours = minutes / 60
            val remainingMin = minutes % 60
            "${hours}h ${remainingMin}min"
        } else if (minutes > 0) {
            "${minutes}min ${String.format("%02d", seconds)}s"
        } else {
            "${seconds}s"
        }
    }

    /**
     * Mostra o overlay completo: topBar (nome, badge ao vivo, qualidade, fechar)
     * e bottomControls (play/pause, avançar, retroceder, progresso).
     */
    private fun showOverlay() {
        cancelHideOverlay()
        overlayVisible = true
        Timber.d("Overlay visivel (nome/badges/controles)")
        binding.topBar.visibility = View.VISIBLE
        binding.bottomControls.visibility = View.VISIBLE
        // No controle remoto o foco precisa cair num botao; senao a seta nao
        // sai do lugar e o OK nao faz nada.
        if (TvScreen.isTelevision(this)) binding.btnPlayPause.requestFocus()
    }

    /**
     * Esconde o overlay completo: topBar e bottomControls.
     * Fica apenas o conteudo passando na tela (estilo Netflix/Prime).
     */
    private fun hideOverlay() {
        cancelHideOverlay()
        overlayVisible = false
        Timber.d("Overlay oculto (apenas video)")
        if (TvScreen.isTelevision(this)) binding.btnPlayPause.clearFocus()
        binding.topBar.visibility = View.GONE
        binding.bottomControls.visibility = View.GONE
    }

    /** Alterna a visibilidade do overlay ao tocar na tela. */
    private fun toggleOverlay() {
        if (overlayVisible) {
            hideOverlay()
        } else {
            showOverlay()
            // Reagenda o escondimento automatico apos 3 segundos
            scheduleHideOverlay()
        }
    }

    /**
     * Agenda o escondimento do overlay apos um delay,
     * para nao atrapalhar a visao do conteudo (estilo Netflix/Prime).
     */
    private fun scheduleHideOverlay() {
        cancelHideOverlay()
        hideOverlayCallback = object : Runnable {
            override fun run() {
                hideOverlay()
            }
        }
        handler.postDelayed(hideOverlayCallback!!, HIDE_OVERLAY_DELAY_MS)
    }

    private fun cancelHideOverlay() {
        hideOverlayCallback?.let { handler.removeCallbacks(it) }
        hideOverlayCallback = null
    }

    /**
     * Volta ao ponto padrao (ao vivo) usando o mesmo player. Sem release e sem
     * trocar a surface, o canal continua sem o "pisca" de recarregamento.
     */
    private fun resumeFromDefaultPosition() {
        if (stopped) return
        val current = player ?: run {
            scheduleReconnect()
            return
        }

        hideError()
        hideReconnecting()
        if (channelKind != ChannelKind.LIVE && !isLive) {
            val saved = runCatching { catalog.progress(streamUrl)?.positionMs }.getOrNull() ?: 0L
            val target = if (saved > 0) saved else current.currentPosition.coerceAtLeast(0)
            current.seekTo(target)
        } else {
            current.seekToDefaultPosition()
        }
        current.prepare()
        current.playWhenReady = true

        // Se nao voltar sozinho, cai na reconexao completa.
        handler.postDelayed({
            if (!stopped && player === current &&
                current.playbackState != Player.STATE_READY && !current.isPlaying
            ) {
                scheduleReconnect()
            }
        }, RESUME_TIMEOUT_MS)
    }

    /**
     * Tenta corrigir o motivo da falha antes de reconectar as cegas.
     *
     * 1. Container/manifesto diferente da extensao: forca HLS (o caso do
     *    provedor que entrega um .m3u8 numa URL .ts ou sem extensao).
     * 2. A fonte atual pode estar bloqueada: alterna entre direto e proxy.
     */
    private fun tryPlaybackFallback(error: PlaybackException): Boolean {
        val code = error.errorCode

        if (!containerFallbackTried &&
            PlaybackSupport.containerFallbackWorthy(code) &&
            PlaybackSupport.mimeType(streamUrl) != MimeTypes.APPLICATION_M3U8
        ) {
            containerFallbackTried = true
            mimeOverride = MimeTypes.APPLICATION_M3U8
            Timber.i("Fallback: conteudo parece HLS; forcando o manifesto")
            retryNow()
            return true
        }

        if (!sourceFallbackTried && PlaybackSupport.sourceFallbackWorthy(code)) {
            sourceFallbackTried = true
            useProxy = !useProxy
            Timber.i("Fallback: alternando fonte (proxy=%s)", useProxy)
            retryNow()
            return true
        }

        return false
    }

    /** Recria o player logo apos o listener retornar, sem esperar o backoff. */
    private fun retryNow() {
        if (reconnectPending || stopped || isFinishing || isDestroyed) return
        reconnectPending = true
        handler.postDelayed({
            reconnectPending = false
            if (!stopped && !isFinishing && !isDestroyed) preparePlayer()
        }, FALLBACK_RETRY_DELAY_MS)
    }

    /**
     * Erros de rede/IO depois de o canal ja estar tocando costumam ser
     * passageiros: religar no mesmo player e mais rapido e nao pisca a tela.
     */
    private fun shouldRecoverInPlace(error: PlaybackException): Boolean {
        if (softRecoveryAttempts >= MAX_SOFT_RECOVERIES) return false
        if (lastReadyAt == 0L) return false
        return when (error.errorCode) {
            PlaybackException.ERROR_CODE_IO_UNSPECIFIED,
            PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED,
            PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT,
            PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE,
            -> true

            else -> false
        }
    }

    // ------------------------------------------------------------------
    // Reconexao automatica
    // ------------------------------------------------------------------

    private fun scheduleReconnect() {
        if (stopped || isFinishing || isDestroyed || reconnectPending || fatalPlaybackError) return

        reconnectPending = true
        reconnectAttempt++
        val delayMs = delayFor(reconnectAttempt)
        showReconnecting(reconnectAttempt)

        if (reconnectAttempt >= SHOW_ERROR_AFTER) {
            showError(lastErrorDetail ?: getString(R.string.player_error_title))
        }

        Timber.i("Reconectando em %d ms (tentativa %d)", delayMs, reconnectAttempt)
        handler.postDelayed({
            reconnectPending = false
            if (!stopped && !isFinishing && !isDestroyed) preparePlayer()
        }, delayMs)
    }

    private fun delayFor(attempt: Int): Long = when {
        attempt <= 1 -> 1_000L
        attempt == 2 -> 2_000L
        attempt == 3 -> 4_000L
        attempt == 4 -> 8_000L
        else -> 15_000L
    }

    /** Se o canal ficou tocando bastante antes de cair, recomeca o backoff. */
    private fun resetBackoffIfStable() {
        if (lastReadyAt > 0L && SystemClock.elapsedRealtime() - lastReadyAt >= STABLE_PLAYBACK_MS) {
            reconnectAttempt = 0
            softRecoveryAttempts = 0
            // Uma queda depois de meia hora pode ser de rede: permite tentar
            // a outra fonte de novo.
            sourceFallbackTried = false
        }
    }

    private fun showReconnecting(attempt: Int) {
        if (attempt < SHOW_ERROR_AFTER) {
            binding.reconnectText.visibility = View.VISIBLE
            binding.reconnectText.text = getString(R.string.reconnecting_attempt, attempt)
        } else {
            binding.reconnectText.visibility = View.GONE
        }
    }

    private fun hideReconnecting() {
        binding.reconnectText.visibility = View.GONE
    }

    private fun showError(detail: String) {
        binding.errorContainer.visibility = View.VISIBLE
        binding.errorText.text = getString(
            R.string.player_error_detail,
            LogUtils.redactUrl(streamUrl),
            detail,
        )
        binding.btnExternal.visibility =
            if (externalPlayerIntent() != null) View.VISIBLE else View.GONE
    }

    private fun hideError() {
        binding.errorContainer.visibility = View.GONE
        binding.btnExternal.visibility = View.GONE
    }

    /**
     * Mensagem de erro util para o assinante e para o suporte: codigo do
     * ExoPlayer, codec/faixas selecionadas e um texto amigavel quando o
     * aparelho nao suporta o video. Nunca inclui a URL completa.
     */
    private fun describePlaybackError(error: PlaybackException): String {
        val amigavel = when (error.errorCode) {
            PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED,
            PlaybackException.ERROR_CODE_DECODING_FORMAT_EXCEEDS_CAPABILITIES,
            -> getString(R.string.player_error_codec_unsupported)

            PlaybackException.ERROR_CODE_DECODER_INIT_FAILED,
            PlaybackException.ERROR_CODE_DECODER_QUERY_FAILED,
            PlaybackException.ERROR_CODE_DECODING_FAILED,
            PlaybackException.ERROR_CODE_AUDIO_TRACK_INIT_FAILED,
            -> getString(R.string.player_error_decoder)

            else -> null
        }
        val detalhe = LogUtils.redactText(error.cause?.message.orEmpty()).take(220)
        return buildString {
            amigavel?.let { append(it).append('\n') }
            append(error.errorCode).append(' ').append(error.errorCodeName)
            if (detalhe.isNotBlank()) append(": ").append(detalhe)
            trackSummary()?.let { append('\n').append(it) }
        }
    }

    /** Codec/resolucao das faixas selecionadas, sem expor a origem do stream. */
    private fun trackSummary(): String? {
        val tracks = player?.currentTracks ?: return null

        fun selected(type: Int): String? {
            val group = tracks.groups.firstOrNull { it.type == type && it.isSelected } ?: return null
            for (index in 0 until group.length) {
                if (!group.isTrackSelected(index)) continue
                val format = group.getTrackFormat(index)
                val partes = listOfNotNull(
                    format.sampleMimeType,
                    format.codecs,
                    if (format.width > 0 && format.height > 0) {
                        "${format.width}x${format.height}"
                    } else {
                        null
                    },
                )
                return partes.joinToString(" ").ifBlank { null }
            }
            return null
        }

        val video = selected(C.TRACK_TYPE_VIDEO)
        val audio = selected(C.TRACK_TYPE_AUDIO)
        if (video == null && audio == null) return null
        return listOfNotNull(
            video?.let { getString(R.string.player_track_video, it) },
            audio?.let { getString(R.string.player_track_audio, it) },
        ).joinToString(" · ")
    }

    /**
     * Intencao para abrir a URL original num player externo (VLC, mpv...).
     * Serve para codecs/containers que o Media3 nao decodifica, como AVI,
     * WMV e HEVC sem decoder no aparelho.
     */
    private fun externalPlayerIntent(): Intent? {
        val uri = Uri.parse(streamUrl)
        // Muitos players registram "video/*" mas nao o MIME exato do TS/HLS.
        val mimes = listOfNotNull(PlaybackSupport.mimeType(streamUrl), "video/*").distinct()
        for (mime in mimes) {
            val view = Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime)
            val encontrados = packageManager.queryIntentActivities(view, 0)
                .filter { it.activityInfo.packageName != packageName }
            if (encontrados.isNotEmpty()) {
                return Intent.createChooser(view, getString(R.string.player_open_external))
            }
        }
        return null
    }

    /** Abre o player externo; devolve false quando nao ha app compativel. */
    private fun openExternalPlayer(): Boolean {
        val intent = externalPlayerIntent()
        if (intent == null) {
            Toast.makeText(this, R.string.player_no_external, Toast.LENGTH_LONG).show()
            return false
        }
        return try {
            startActivity(intent)
            true
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, R.string.player_external_failed, Toast.LENGTH_LONG).show()
            false
        }
    }

    /**
     * AVI/WMV/RMVB e protocolos como RTMP/UDP nao tem suporte no Media3.
     * Em vez de deixar a tela preta, explica e oferece o player externo.
     */
    private fun showUnsupportedFormatDialog() {
        if (isFinishing || isDestroyed) return
        val rotulo = PlaybackSupport.extension(streamUrl)
            .ifBlank { PlaybackSupport.scheme(streamUrl) }
            .uppercase()
            .ifBlank { getString(R.string.player_unknown_format) }

        val temExterno = externalPlayerIntent() != null
        val builder = MaterialAlertDialogBuilder(this)
            .setTitle(R.string.player_unsupported_title)
            .setMessage(getString(R.string.player_unsupported_message, rotulo))
            .setCancelable(false)
            .setPositiveButton(R.string.player_try_anyway) { _, _ -> preparePlayer() }
            .setNegativeButton(R.string.close) { _, _ -> finish() }
        if (temExterno) {
            builder.setNeutralButton(R.string.player_open_external) { _, _ ->
                if (openExternalPlayer()) finish()
            }
        }
        builder.show()
    }

    private fun releasePlayer() {
        saveCurrentProgress()
        handler.removeCallbacksAndMessages(null)
        cancelVodProgress()
        cancelHideOverlay()
        reconnectPending = false
        binding.playerView.player = null
        player?.release()
        player = null
    }

    // ------------------------------------------------------------------
    // Limite de telas (sessao de stream no servidor)
    // ------------------------------------------------------------------

    /**
     * Registra no servidor que esta tela vai tocar.
     *
     * Se a conta ja estiver com todas as telas do plano em uso, o player fecha
     * com explicacao — antes o plano prometia 1 tela e entregava quantas
     * quisessem.
     */
    private fun startStreamSession() {
        if (limitDialogShown || accessBlocked) return
        lifecycleScope.launch {
            val token = authorizedToken() ?: return@launch
            registerStreamSession(token)
        }
    }

    /**
     * Registra a tela no servidor. Um 401 pode ser so o token curto vencido:
     * renova e tenta uma unica vez antes de bloquear.
     */
    private suspend fun registerStreamSession(token: String, allowRefresh: Boolean = true) {
        try {
            val info = api.playStream(token, streamUrl, channelName)
            streamSessionId = info.sessionId
            startHeartbeat(info.heartbeatInSeconds)
        } catch (e: EftvApi.ApiException) {
            when {
                e.statusCode == 403 && e.errorCode == "stream_limit" -> {
                    showStreamLimitDialog(e.detail)
                }

                e.statusCode == 401 && allowRefresh -> {
                    val renewed = authorizedToken(forceRefresh = true)
                    if (renewed != null) {
                        registerStreamSession(renewed, allowRefresh = false)
                    } else {
                        showAccessBlocked(e.detail)
                    }
                }

                // 401/403 sem ser limite de tela: assinatura vencida,
                // e-mail nao confirmado ou aparelho bloqueado. Antes o
                // player ignorava e o video continuava no catalogo salvo,
                // entao quem vencia o trial assistia de graca.
                e.statusCode == 401 || e.statusCode == 403 -> {
                    showAccessBlocked(e.detail)
                }

                else -> {
                    // Servidor fora do ar, erro interno, etc: nao bloqueia.
                    // O app tem tolerancia offline e nao pode virar refem da API.
                    Timber.w(e, "Sem registrar a sessao de stream")
                }
            }
        } catch (e: Exception) {
            // Rede fora: nao bloqueia (tolerancia offline).
            Timber.w(e, "Sem registrar a sessao de stream")
        }
    }

    /** Token valido; renova com o refresh quando o curto expirou. */
    private suspend fun authorizedToken(forceRefresh: Boolean = false): String? {
        val token = session.accessToken() ?: return null
        if (!forceRefresh && !session.isAccessTokenExpired()) return token
        val refresh = session.refreshToken() ?: return null
        return runCatching {
            val tokens = api.refresh(refresh)
            session.save(tokens, session.email().orEmpty(), session.isEmailVerified())
            tokens.accessToken
        }.getOrNull()
    }

    /** Heartbeat periodico: mantem a vaga desta tela enquanto o video toca. */
    private fun startHeartbeat(intervalSeconds: Long) {
        heartbeatJob?.cancel()
        val interval = intervalSeconds.coerceAtLeast(15L) * 1000
        heartbeatJob = lifecycleScope.launch {
            while (isActive) {
                delay(interval)
                val id = streamSessionId ?: return@launch
                val token = authorizedToken() ?: continue
                try {
                    api.heartbeatStream(token, id)
                } catch (e: EftvApi.ApiException) {
                    when (e.statusCode) {
                        409 -> {
                            // O servidor encerrou a sessao: nao insiste.
                            streamSessionId = null
                            return@launch
                        }

                        // A assinatura venceu (ou o aparelho foi removido)
                        // enquanto o canal estava aberto: para o video.
                        401, 403 -> {
                            streamSessionId = null
                            showAccessBlocked(e.detail)
                            return@launch
                        }
                    }
                } catch (_: Exception) {
                    // Rede oscilou: o proximo ciclo tenta de novo.
                }
            }
        }
    }

    /** Fecha a sessao e libera a vaga na hora em que o player fecha. */
    private fun stopStreamSession() {
        heartbeatJob?.cancel()
        heartbeatJob = null
        val id = streamSessionId ?: return
        streamSessionId = null
        // Fora da thread principal: liberar a vaga nao pode atrasar o
        // fechamento do player (era o que gerava o "app nao responde").
        AppScope.io.launch {
            val token = authorizedToken() ?: session.accessToken() ?: return@launch
            runCatching { api.stopStream(token, id) }
        }
    }

    private fun showStreamLimitDialog(message: String) {
        if (limitDialogShown || isFinishing || isDestroyed) return
        limitDialogShown = true
        player?.playWhenReady = false
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.stream_limit_title)
            .setMessage(message.ifBlank { getString(R.string.stream_limit_message) })
            .setCancelable(false)
            .setPositiveButton(R.string.stream_limit_ok) { _, _ -> finish() }
            .show()
    }

    /**
     * Assinatura vencida/bloqueada: interrompe o video e leva ao pagamento.
     *
     * A checagem e feita quando o servidor recusa `/player/play` ou o
     * heartbeat. Falha de rede continua liberada (tolerancia offline).
     */
    private fun showAccessBlocked(detail: String) {
        if (accessBlocked || isFinishing || isDestroyed) return
        accessBlocked = true
        player?.playWhenReady = false
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.subscription_inactive_title)
            .setMessage(detail.ifBlank { getString(R.string.subscription_inactive_message) })
            .setCancelable(false)
            .setPositiveButton(R.string.subscription_subscribe_now) { _, _ ->
                startActivity(
                    Intent(this, AccountActivity::class.java)
                        .putExtra(AccountActivity.EXTRA_TAB, AccountActivity.TAB_SUBSCRIPTION),
                )
                finish()
            }
            .setNegativeButton(R.string.close) { _, _ -> finish() }
            .show()
    }

    /**
     * Android TV / controle remoto: OK mostra os controles quando estao
     * escondidos. Sem isso o assinante de TV fica sem menu nenhum.
     *
     * Tambem atende os botoes que o controle manda direto: esquerda/direita
     * pulam 10 s (sem abrir o menu), play/pause do controle funciona e
     * VOLTAR fecha o menu em vez de sair do canal.
     */
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val isEnter = event.keyCode == KeyEvent.KEYCODE_DPAD_CENTER ||
            event.keyCode == KeyEvent.KEYCODE_ENTER
        if (event.action == KeyEvent.ACTION_DOWN && isEnter && !overlayVisible) {
            showOverlay()
            scheduleHideOverlay()
            return true
        }

        // repeatCount == 0: segurar a seta no controle nao vira 200 s de salto.
        if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
            when (event.keyCode) {
                KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_HEADSETHOOK -> {
                    togglePlayPause()
                    return true
                }

                KeyEvent.KEYCODE_DPAD_LEFT -> if (!overlayVisible) {
                    seekBy(-SEEK_STEP_MS)
                    showOverlay()
                    scheduleHideOverlay()
                    return true
                }

                KeyEvent.KEYCODE_DPAD_RIGHT -> if (!overlayVisible) {
                    seekBy(SEEK_STEP_MS)
                    showOverlay()
                    scheduleHideOverlay()
                    return true
                }

                KeyEvent.KEYCODE_BACK -> if (overlayVisible) {
                    hideOverlay()
                    return true
                }
            }
        }
        return super.dispatchKeyEvent(event)
    }

    private fun hideSystemBars() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val controller = WindowInsetsControllerCompat(window, binding.root)
        controller.hide(WindowInsetsCompat.Type.systemBars())
        controller.systemBarsBehavior =
            WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) hideSystemBars()
    }

    override fun onDestroy() {
        stopped = true
        prepareJob?.cancel()
        stopStreamSession()
        releasePlayer()
        super.onDestroy()
    }

    /**
     * Relata falha de reprodução com a rede e se o proxy local foi usado.
     *
     * É o dado que faltava para separar "DNS da operadora" de "bloqueio do
     * provedor": sem ele o erro chegava só como "não abre nos dados móveis".
     * Limitado a um relato por meia hora para não inundar o backend.
     */
    private fun reportPlaybackFailure(
        error: PlaybackException,
        viaProxy: Boolean,
        mime: String?,
    ) {
        val agora = System.currentTimeMillis()
        if (agora - lastPlaybackReportAt < PLAYBACK_REPORT_INTERVAL_MS) return
        lastPlaybackReportAt = agora
        val rede = NetworkInfo.label(this)
        val faixas = trackSummary().orEmpty()
        AppScope.io.launch {
            runCatching {
                api.reportCrash(
                    message = "player [$rede] proxy=$viaProxy mime=${mime ?: "auto"} " +
                        "code=${error.errorCode} ${error.errorCodeName}: " +
                        LogUtils.redactText(error.message.orEmpty()).take(180) +
                        faixas.takeIf { it.isNotBlank() }?.let { " | $it" }.orEmpty(),
                    stacktrace = LogUtils.redactThrowable(error),
                    appVersion = BuildConfig.VERSION_NAME,
                    device = android.os.Build.MODEL.orEmpty(),
                    android = android.os.Build.VERSION.RELEASE.orEmpty(),
                )
            }
        }
    }

    companion object {
        private const val STABLE_PLAYBACK_MS = 30_000L
        private const val SHOW_ERROR_AFTER = 5
        private const val RESUME_TIMEOUT_MS = 7_000L
        private const val LIVE_TARGET_OFFSET_MS = 8_000L

        /** Delay para esconder nome/badges apos o conteudo comecar a tocar (ms). */
        private const val HIDE_OVERLAY_DELAY_MS = 3000L

        /** Intervalo de atualizacao dos controles do player (ms). */
        private const val UI_TICK_MS = 500L

        /** Quanto os botoes de avancar/retroceder pulam (ms). */
        private const val SEEK_STEP_MS = 10_000L

        // Buffer: segura mais alguns segundos para atravessar oscilacao de rede.
        private const val MIN_BUFFER_MS = 15_000
        private const val MAX_BUFFER_MS = 40_000
        private const val BUFFER_FOR_PLAYBACK_MS = 1_500
        private const val BUFFER_FOR_PLAYBACK_AFTER_REBUFFER_MS = 3_000
        private const val MAX_LOAD_RETRIES = 6
        private const val MAX_SOFT_RECOVERIES = 2

        /** Espera curta antes de recriar o player com outra fonte/container. */
        private const val FALLBACK_RETRY_DELAY_MS = 300L

        /** No máximo um relato de falha de reprodução por meia hora. */
        private const val PLAYBACK_REPORT_INTERVAL_MS = 30 * 60 * 1000L

        /** Nao retoma se o progresso salvo estiver no comeco/fim demais. */
        private const val RESUME_MIN_MS = 5_000L
        private const val RESUME_END_GUARD_MS = 10_000L

        /** Intervalo para gravar a posicao do VOD (ms). */
        private const val PROGRESS_SAVE_INTERVAL_MS = 5_000L

        const val EXTRA_URL = "extra_url"
        const val EXTRA_NAME = "extra_name"
        const val EXTRA_LOGO = "extra_logo"
        const val EXTRA_USER_AGENT = "extra_user_agent"
        const val EXTRA_REFERER = "extra_referer"
        const val EXTRA_KIND = "extra_kind"
    }
}
