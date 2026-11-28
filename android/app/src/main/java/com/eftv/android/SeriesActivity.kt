package com.eftv.android

import android.content.Intent
import android.graphics.Typeface
import android.net.Uri
import android.os.Bundle
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.isVisible
import androidx.lifecycle.lifecycleScope
import androidx.recyclerview.widget.LinearLayoutManager
import com.eftv.android.data.CatalogStore
import com.eftv.android.data.Channel
import com.eftv.android.data.ChannelKind
import com.eftv.android.data.TitleMetadata
import com.eftv.android.data.TitleMetadataRepository
import com.eftv.android.databinding.ActivitySeriesBinding
import com.eftv.android.ui.EpisodeAdapter
import com.eftv.android.ui.loadSeriesCover
import com.google.android.material.tabs.TabLayout
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import timber.log.Timber
import kotlin.math.roundToInt

/**
 * Detalhe de uma serie: capa, abas de temporada e a lista de episodios.
 * Tocar num episodio abre o player.
 */
class SeriesActivity : AppCompatActivity() {

    private lateinit var binding: ActivitySeriesBinding
    private val catalog by lazy { CatalogStore.get(this) }
    private val metadata by lazy { TitleMetadataRepository.get(this) }

    private val adapter = EpisodeAdapter(::playEpisode)
    private var seasons: List<Int> = emptyList()
    private var episodesBySeason: Map<Int, List<Channel>> = emptyMap()

    private var seriesKey = ""
    private var seriesTitle = ""
    private var seriesLogo = ""
    private var userAgent: String? = null
    private var favorite = false
    private var sinopseExpandida = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivitySeriesBinding.inflate(layoutInflater)
        setContentView(binding.root)

        seriesKey = intent.getStringExtra(EXTRA_KEY).orEmpty()
        seriesTitle = intent.getStringExtra(EXTRA_TITLE).orEmpty()
        seriesLogo = intent.getStringExtra(EXTRA_LOGO).orEmpty()
        userAgent = intent.getStringExtra(EXTRA_USER_AGENT)

        setSupportActionBar(binding.toolbar)
        supportActionBar?.title = seriesTitle
        binding.toolbar.setNavigationIcon(R.drawable.ic_arrow_back)
        binding.toolbar.setNavigationOnClickListener { finish() }

        binding.seriesTitle.text = seriesTitle
        // Capa pela API, pelo titulo da serie: o logo da playlist costuma ser
        // uma imagem aleatoria. Sem resultado, fica a arte gerada localmente.
        binding.seriesPoster.loadSeriesCover(seriesTitle, R.drawable.ic_series)

        binding.seriesFavorite.setOnClickListener { alternarFavorito() }
        binding.seriesSynopsis.setOnClickListener {
            sinopseExpandida = !sinopseExpandida
            binding.seriesSynopsis.maxLines = if (sinopseExpandida) 100 else 4
            binding.seriesSynopsis.ellipsize = if (sinopseExpandida) null else android.text.TextUtils.TruncateAt.END
        }
        carregarFavorito()

        binding.episodeList.layoutManager = LinearLayoutManager(this)
        binding.episodeList.adapter = adapter

        binding.seasonTabs.addOnTabSelectedListener(object : TabLayout.OnTabSelectedListener {
            override fun onTabSelected(tab: TabLayout.Tab) {
                showSeason(tab.position)
            }

            override fun onTabUnselected(tab: TabLayout.Tab) = Unit
            override fun onTabReselected(tab: TabLayout.Tab) = Unit
        })

        loadEpisodes()
        carregarMetadados()
    }

    override fun onResume() {
        super.onResume()
        TvScreen.apply(this)
        carregarFavorito()
        // Ao voltar do player, atualiza "min restantes" dos episodios.
        val urls = episodesBySeason.values.flatten().map { it.url }
        if (urls.isEmpty()) return
        lifecycleScope.launch {
            val progress = withContext(Dispatchers.IO) { catalog.progressFor(urls) }
            adapter.updateProgress(progress)
        }
    }

    private fun loadEpisodes() {
        binding.loading.isVisible = true
        lifecycleScope.launch {
            val episodes = try {
                withContext(Dispatchers.IO) { catalog.episodes(seriesKey) }
            } catch (e: Exception) {
                Timber.e(e, "Falha ao carregar episodios de %s", seriesKey)
                emptyList()
            }
            binding.loading.isVisible = false

            // Mesma temporada/episodio repetido pelo provedor: fica o primeiro.
            val unique = episodes.distinctBy { it.season to it.episode }
            episodesBySeason = unique.groupBy { it.season }.toSortedMap()
            seasons = episodesBySeason.keys.toList()

            if (unique.isEmpty()) {
                binding.emptyText.isVisible = true
                binding.seasonTabs.isVisible = false
                return@launch
            }

            binding.seriesSummary.text = buildSummary(seasons.size, unique.size)
            binding.seasonTabs.removeAllTabs()
            seasons.forEach { season ->
                binding.seasonTabs.addTab(
                    binding.seasonTabs.newTab().setText(seasonLabel(season)),
                )
            }
            // Com uma unica temporada as abas nao ajudam.
            binding.seasonTabs.isVisible = seasons.size > 1
            showSeason(0)
            resumeWhereYouLeftOff(unique)
        }
    }

    /**
     * Se o usuario ja comecou a ver a serie, abre na temporada e no episodio
     * em que parou em vez de sempre comecar do primeiro.
     */
    private fun resumeWhereYouLeftOff(episodes: List<Channel>) {
        val urls = episodes.map { it.url }
        lifecycleScope.launch {
            val progress = withContext(Dispatchers.IO) { catalog.progressFor(urls) }
            val watched = episodes
                .filter { (progress[it.url]?.positionMs ?: 0L) > 30_000L }
                .maxByOrNull { progress[it.url]?.positionMs ?: 0L }
                ?: return@launch

            val seasonIndex = episodesBySeason.keys.indexOf(watched.season)
            if (seasonIndex >= 0) {
                if (binding.seasonTabs.isVisible) {
                    binding.seasonTabs.getTabAt(seasonIndex)?.select()
                } else {
                    showSeason(seasonIndex)
                }
            }
            val index = episodesBySeason[watched.season]
                ?.indexOfFirst { it.url == watched.url } ?: -1
            if (index >= 0) binding.episodeList.scrollToPosition(index)
        }
    }

    private fun showSeason(index: Int) {
        val season = seasons.getOrNull(index) ?: return
        adapter.submit(episodesBySeason[season].orEmpty())
        binding.episodeList.scrollToPosition(0)
    }

    private fun seasonLabel(season: Int): String =
        if (season == 0) {
            getString(R.string.series_season_specials)
        } else {
            getString(R.string.series_season_tab, season)
        }

    private fun buildSummary(seasonCount: Int, episodeCount: Int): String {
        val seasonsText =
            resources.getQuantityString(R.plurals.series_seasons_count, seasonCount, seasonCount)
        val episodesText =
            resources.getQuantityString(R.plurals.series_episodes_count, episodeCount, episodeCount)
        return "$seasonsText · $episodesText"
    }

    private fun carregarMetadados() {
        binding.seriesSynopsis.text = getString(R.string.details_loading)
        lifecycleScope.launch {
            val local = try {
                withContext(Dispatchers.IO) { catalog.seriesDetails(seriesKey) }
            } catch (e: Exception) {
                Timber.w(e, "Falha ao ler metadados locais da serie %s", seriesKey)
                null
            }
            if (local != null) renderMetadados(localParaMetadata(local))

            val base = local ?: Channel(
                name = seriesTitle,
                group = "",
                logo = seriesLogo,
                url = "",
                kind = ChannelKind.SERIES,
                seriesTitle = seriesTitle,
            )
            val completo = try {
                metadata.buscar(base)
            } catch (e: Exception) {
                Timber.w(e, "Falha ao buscar metadados da serie %s", seriesTitle)
                localParaMetadata(base)
            }
            renderMetadados(completo)
        }
    }

    private fun localParaMetadata(channel: Channel): TitleMetadata = TitleMetadata(
        titulo = seriesTitle,
        sinopse = channel.descricao,
        ano = channel.ano,
        elenco = lista(channel.elenco),
        generos = lista(channel.genero),
        diretor = channel.diretor,
        duracaoMinutos = channel.duracaoMinutos,
        nota = channel.nota,
    )

    private fun renderMetadados(meta: TitleMetadata) {
        val partes = ArrayList<String>(4)
        if (meta.ano > 0) partes.add(meta.ano.toString())
        if (meta.duracaoMinutos > 0) partes.add("${meta.duracaoMinutos} min")
        if (meta.nota.isNotBlank()) partes.add("★ ${meta.nota}")
        if (meta.status.isNotBlank()) partes.add(meta.status)
        binding.seriesMeta.text = partes.joinToString(" · ")
        binding.seriesMeta.isVisible = partes.isNotEmpty()

        binding.seriesSynopsis.text = meta.sinopse.ifBlank {
            getString(R.string.details_unavailable)
        }

        val extras = ArrayList<String>(3)
        if (meta.diretor.isNotBlank()) {
            extras.add(getString(R.string.details_director) + ": " + meta.diretor)
        }
        if (meta.generos.isNotEmpty()) extras.add(meta.generos.joinToString(" · "))
        if (meta.elenco.isNotEmpty()) {
            extras.add(
                getString(R.string.details_cast) + ": " +
                    meta.elenco.take(10).joinToString(" · "),
            )
        }
        binding.seriesCast.text = extras.joinToString(" · ")
        binding.seriesCast.isVisible = extras.isNotEmpty()

        renderFicha(meta)
        renderFonte(meta)
    }

    private fun renderFicha(meta: TitleMetadata) {
        val ficha = binding.seriesFicha
        ficha.removeAllViews()
        adicionarLinha(ficha, getString(R.string.details_writer), meta.roteiro)
        adicionarLinha(ficha, getString(R.string.details_country), meta.pais)
        adicionarLinha(ficha, getString(R.string.details_language), meta.idioma)
        adicionarLinha(ficha, getString(R.string.details_network), meta.emissora)

        val temporadas = ArrayList<String>(2)
        if (meta.temporadas > 0) {
            temporadas.add(
                resources.getQuantityString(
                    R.plurals.series_seasons_count,
                    meta.temporadas,
                    meta.temporadas,
                ),
            )
        }
        if (meta.episodios > 0) {
            temporadas.add(
                resources.getQuantityString(
                    R.plurals.series_episodes_count,
                    meta.episodios,
                    meta.episodios,
                ),
            )
        }
        adicionarLinha(ficha, getString(R.string.details_seasons), temporadas.joinToString(" · "))
        adicionarLinha(ficha, getString(R.string.details_status), meta.status)
        ficha.isVisible = ficha.childCount > 0
    }

    private fun adicionarLinha(container: LinearLayout, rotulo: String, valor: String) {
        if (valor.isBlank()) return
        val linha = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(8) }
        }
        val label = TextView(this).apply {
            text = rotulo
            setTextColor(ContextCompat.getColor(this@SeriesActivity, R.color.primary))
            textSize = 11f
            typeface = Typeface.DEFAULT_BOLD
            layoutParams = LinearLayout.LayoutParams(
                dp(96),
                LinearLayout.LayoutParams.WRAP_CONTENT,
            )
        }
        val value = TextView(this).apply {
            text = valor
            setTextColor(ContextCompat.getColor(this@SeriesActivity, R.color.on_surface_variant))
            textSize = 14f
            layoutParams = LinearLayout.LayoutParams(
                0,
                LinearLayout.LayoutParams.WRAP_CONTENT,
                1f,
            )
        }
        linha.addView(label)
        linha.addView(value)
        container.addView(linha)
    }

    private fun renderFonte(meta: TitleMetadata) {
        val fonte = binding.seriesSource
        val rotulo = meta.fonte.ifBlank { meta.link }
        if (rotulo.isBlank()) {
            fonte.text = ""
            fonte.setOnClickListener(null)
            fonte.isVisible = false
            return
        }
        fonte.text = getString(R.string.details_source, rotulo)
        fonte.isVisible = true
        if (meta.link.isNotBlank()) {
            fonte.setOnClickListener {
                runCatching {
                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(meta.link)))
                }
            }
        } else {
            fonte.setOnClickListener(null)
        }
    }

    private fun dp(valor: Int): Int = (valor * resources.displayMetrics.density).roundToInt()

    private fun carregarFavorito() {
        if (seriesKey.isBlank()) {
            binding.seriesFavorite.isVisible = false
            return
        }
        lifecycleScope.launch {
            favorite = try {
                withContext(Dispatchers.IO) { catalog.isSeriesFavorite(seriesKey) }
            } catch (e: Exception) {
                Timber.w(e, "Falha ao ler favorito da serie %s", seriesKey)
                false
            }
            atualizarFavorito()
        }
    }

    private fun alternarFavorito() {
        if (seriesKey.isBlank()) return
        lifecycleScope.launch {
            favorite = withContext(Dispatchers.IO) {
                catalog.setSeriesFavorite(seriesKey, !favorite)
            }
            atualizarFavorito()
            Toast.makeText(
                this@SeriesActivity,
                if (favorite) R.string.favorite_saved else R.string.favorite_removed,
                Toast.LENGTH_SHORT,
            ).show()
        }
    }

    private fun atualizarFavorito() {
        binding.seriesFavorite.isVisible = true
        binding.seriesFavorite.setImageResource(
            if (favorite) R.drawable.ic_star else R.drawable.ic_star_outline,
        )
        binding.seriesFavorite.contentDescription = getString(
            if (favorite) R.string.favorite_remove else R.string.favorite_add,
        )
    }

    private fun lista(valor: String): List<String> =
        valor.split(Regex("""\s*[,;|]\s*"""))
            .map { it.trim() }
            .filter { it.isNotEmpty() }

    private fun playEpisode(episode: Channel) {
        lifecycleScope.launch(Dispatchers.IO) {
            catalog.markRecent(episode.url)
        }
        startActivity(
            Intent(this, PlayerActivity::class.java).apply {
                putExtra(PlayerActivity.EXTRA_URL, episode.url)
                putExtra(PlayerActivity.EXTRA_NAME, episode.name)
                putExtra(PlayerActivity.EXTRA_LOGO, episode.logo.ifBlank { seriesLogo })
                putExtra(PlayerActivity.EXTRA_USER_AGENT, episode.userAgent ?: userAgent)
                putExtra(PlayerActivity.EXTRA_REFERER, episode.referer)
                putExtra(PlayerActivity.EXTRA_KIND, episode.kind.name)
            }
        )
    }

    companion object {
        const val EXTRA_KEY = "extra_series_key"
        const val EXTRA_TITLE = "extra_series_title"
        const val EXTRA_LOGO = "extra_series_logo"
        const val EXTRA_USER_AGENT = "extra_series_user_agent"
    }
}
