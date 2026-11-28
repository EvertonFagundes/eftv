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
import com.eftv.android.data.CatalogStore
import com.eftv.android.data.Channel
import com.eftv.android.data.ChannelKind
import com.eftv.android.data.TitleMetadata
import com.eftv.android.data.TitleMetadataRepository
import com.eftv.android.databinding.ActivityDetailsBinding
import com.eftv.android.ui.loadChannelArt
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import timber.log.Timber
import kotlin.math.roundToInt

/**
 * Detalhes de um filme: sinopse, ano, elenco, direcao, generos e duracao.
 *
 * A playlist e a primeira fonte (atributos do #EXTINF); o que faltar e
 * completado pelo TitleMetadataRepository em segundo plano. Os botoes
 * Assistir e Favoritar ficam sempre disponiveis.
 */
class DetailsActivity : AppCompatActivity() {

    private lateinit var binding: ActivityDetailsBinding
    private val catalog by lazy { CatalogStore.get(this) }
    private val metadata by lazy { TitleMetadataRepository.get(this) }

    private var url = ""
    private var name = ""
    private var logo = ""
    private var group = ""
    private var userAgent: String? = null
    private var referer: String? = null
    private var tvgId = ""
    private var favorite = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityDetailsBinding.inflate(layoutInflater)
        setContentView(binding.root)

        url = intent.getStringExtra(EXTRA_URL).orEmpty()
        name = intent.getStringExtra(EXTRA_NAME).orEmpty().ifBlank { "Filme" }
        logo = intent.getStringExtra(EXTRA_LOGO).orEmpty()
        group = intent.getStringExtra(EXTRA_GROUP).orEmpty()
        userAgent = intent.getStringExtra(EXTRA_USER_AGENT)
        referer = intent.getStringExtra(EXTRA_REFERER)
        tvgId = intent.getStringExtra(EXTRA_TVG_ID).orEmpty()

        setSupportActionBar(binding.toolbar)
        supportActionBar?.title = TitleMetadataRepository.limparTitulo(name).first
        binding.toolbar.setNavigationIcon(R.drawable.ic_arrow_back)
        binding.toolbar.setNavigationOnClickListener { finish() }

        binding.detailsKind.text = getString(R.string.details_movie)
        binding.detailsTitle.text = TitleMetadataRepository.limparTitulo(name).first
        binding.detailsPoster.loadChannelArt(channel(), R.drawable.ic_movie)

        val local = TitleMetadata(
            titulo = TitleMetadataRepository.limparTitulo(name).first,
            sinopse = intent.getStringExtra(EXTRA_DESCRIPTION).orEmpty(),
            ano = intent.getIntExtra(EXTRA_YEAR, 0),
            elenco = lista(intent.getStringExtra(EXTRA_CAST)),
            generos = lista(intent.getStringExtra(EXTRA_GENRE)),
            diretor = intent.getStringExtra(EXTRA_DIRECTOR).orEmpty(),
            duracaoMinutos = intent.getIntExtra(EXTRA_DURATION, 0),
            nota = intent.getStringExtra(EXTRA_RATING).orEmpty(),
        )
        render(local)
        // A rede ainda pode completar sinopse/elenco: mantem o indicador ate
        // a segunda renderizacao.
        binding.detailsLoading.isVisible = true
        carregarFavorito()
        atualizarBotaoPlay()

        binding.btnPlay.setOnClickListener { assistir() }
        binding.btnFavorite.setOnClickListener { alternarFavorito() }

        lifecycleScope.launch {
            val completo = try {
                metadata.buscar(channel())
            } catch (e: Exception) {
                Timber.w(e, "Falha ao completar metadados de %s", name)
                local
            }
            render(completo)
        }
    }

    override fun onResume() {
        super.onResume()
        TvScreen.apply(this)
        atualizarBotaoPlay()
    }

    private fun channel(): Channel = Channel(
        name = name,
        group = group,
        logo = logo,
        url = url,
        tvgId = tvgId,
        userAgent = userAgent,
        referer = referer,
        kind = ChannelKind.MOVIE,
        descricao = intent.getStringExtra(EXTRA_DESCRIPTION).orEmpty(),
        ano = intent.getIntExtra(EXTRA_YEAR, 0),
        elenco = intent.getStringExtra(EXTRA_CAST).orEmpty(),
        genero = intent.getStringExtra(EXTRA_GENRE).orEmpty(),
        nota = intent.getStringExtra(EXTRA_RATING).orEmpty(),
        diretor = intent.getStringExtra(EXTRA_DIRECTOR).orEmpty(),
        duracaoMinutos = intent.getIntExtra(EXTRA_DURATION, 0),
    )

    private fun render(meta: TitleMetadata) {
        binding.detailsLoading.isVisible = false
        binding.detailsBody.isVisible = true

        binding.detailsTitle.text = meta.titulo.ifBlank { name }

        val partes = ArrayList<String>(4)
        if (meta.ano > 0) partes.add(meta.ano.toString())
        if (meta.duracaoMinutos > 0) partes.add("${meta.duracaoMinutos} min")
        if (meta.nota.isNotBlank()) partes.add("★ ${meta.nota}")
        if (meta.status.isNotBlank()) partes.add(meta.status)
        binding.detailsMeta.text = partes.joinToString(" · ")

        binding.detailsSynopsis.text = meta.sinopse.ifBlank {
            getString(R.string.details_unavailable)
        }
        binding.detailsCast.text = meta.elenco.joinToString(" · ")
        binding.detailsCastTitle.isVisible = meta.elenco.isNotEmpty()
        binding.detailsCast.isVisible = meta.elenco.isNotEmpty()

        binding.detailsDirector.text = meta.diretor
        binding.detailsDirectorTitle.isVisible = meta.diretor.isNotBlank()
        binding.detailsDirector.isVisible = meta.diretor.isNotBlank()

        binding.detailsGenres.text = meta.generos.joinToString(" · ")
        binding.detailsGenresTitle.isVisible = meta.generos.isNotEmpty()
        binding.detailsGenres.isVisible = meta.generos.isNotEmpty()

        renderFicha(meta)
        renderFonte(meta)

        // O poster da API publica entra quando a logo da playlist falta ou
        // falha; se a logo carregar, ela continua tendo prioridade.
        binding.detailsPoster.loadChannelArt(channel(), R.drawable.ic_movie, meta.poster)
    }

    private fun renderFicha(meta: TitleMetadata) {
        val ficha = binding.detailsFicha
        ficha.removeAllViews()
        adicionarLinha(ficha, getString(R.string.details_writer), meta.roteiro)
        adicionarLinha(ficha, getString(R.string.details_country), meta.pais)
        adicionarLinha(ficha, getString(R.string.details_language), meta.idioma)
        adicionarLinha(ficha, getString(R.string.details_network), meta.emissora)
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
            setTextColor(ContextCompat.getColor(this@DetailsActivity, R.color.primary))
            textSize = 11f
            typeface = Typeface.DEFAULT_BOLD
            layoutParams = LinearLayout.LayoutParams(
                dp(96),
                LinearLayout.LayoutParams.WRAP_CONTENT,
            )
        }
        val value = TextView(this).apply {
            text = valor
            setTextColor(ContextCompat.getColor(this@DetailsActivity, R.color.on_surface_variant))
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
        val fonte = binding.detailsSource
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

    private fun atualizarBotaoPlay() {
        if (url.isBlank()) return
        lifecycleScope.launch {
            val progresso = withContext(Dispatchers.IO) { catalog.progress(url) }
            binding.btnPlay.setText(
                if ((progresso?.positionMs ?: 0L) > 0L) {
                    R.string.details_continue
                } else {
                    R.string.details_watch
                },
            )
        }
    }

    private fun carregarFavorito() {
        if (url.isBlank()) return
        lifecycleScope.launch {
            favorite = withContext(Dispatchers.IO) { catalog.isFavorite(url) }
            atualizarBotaoFavorito()
        }
    }

    private fun alternarFavorito() {
        if (url.isBlank()) return
        lifecycleScope.launch {
            favorite = withContext(Dispatchers.IO) {
                catalog.setFavorite(url, !favorite)
            }
            atualizarBotaoFavorito()
            Toast.makeText(
                this@DetailsActivity,
                if (favorite) R.string.favorite_saved else R.string.favorite_removed,
                Toast.LENGTH_SHORT,
            ).show()
        }
    }

    private fun atualizarBotaoFavorito() {
        binding.btnFavorite.setText(
            if (favorite) R.string.details_favorited else R.string.details_favorite,
        )
        binding.btnFavorite.setIconResource(
            if (favorite) R.drawable.ic_star else R.drawable.ic_star_outline,
        )
    }

    private fun assistir() {
        if (url.isBlank()) return
        lifecycleScope.launch(Dispatchers.IO) {
            catalog.markRecent(url)
        }
        startActivity(
            Intent(this, PlayerActivity::class.java).apply {
                putExtra(PlayerActivity.EXTRA_URL, url)
                putExtra(PlayerActivity.EXTRA_NAME, name)
                putExtra(PlayerActivity.EXTRA_LOGO, logo)
                putExtra(PlayerActivity.EXTRA_USER_AGENT, userAgent)
                putExtra(PlayerActivity.EXTRA_REFERER, referer)
                putExtra(PlayerActivity.EXTRA_KIND, ChannelKind.MOVIE.name)
            }
        )
    }

    private fun lista(valor: String?): List<String> =
        valor.orEmpty()
            .split(Regex("""\s*[,;|]\s*"""))
            .map { it.trim() }
            .filter { it.isNotEmpty() }

    companion object {
        const val EXTRA_URL = "extra_details_url"
        const val EXTRA_NAME = "extra_details_name"
        const val EXTRA_LOGO = "extra_details_logo"
        const val EXTRA_GROUP = "extra_details_group"
        const val EXTRA_DESCRIPTION = "extra_details_description"
        const val EXTRA_YEAR = "extra_details_year"
        const val EXTRA_CAST = "extra_details_cast"
        const val EXTRA_GENRE = "extra_details_genre"
        const val EXTRA_RATING = "extra_details_rating"
        const val EXTRA_DIRECTOR = "extra_details_director"
        const val EXTRA_DURATION = "extra_details_duration"
        const val EXTRA_TVG_ID = "extra_details_tvg_id"
        const val EXTRA_USER_AGENT = "extra_details_user_agent"
        const val EXTRA_REFERER = "extra_details_referer"
    }
}
