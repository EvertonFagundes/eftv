package com.eftv.android.ui

import android.content.Context
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.util.AttributeSet
import android.view.Gravity
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.TextView
import androidx.core.content.ContextCompat
import coil.dispose
import coil.load
import com.eftv.android.data.ViewerProfile
import com.google.android.material.imageview.ShapeableImageView
import com.google.android.material.shape.CornerFamily
import com.google.android.material.shape.RelativeCornerSize
import com.google.android.material.shape.ShapeAppearanceModel

/**
 * Avatar circular do perfil: foto escolhida pelo cliente ou um dos ícones
 * embutidos. Funciona como view comum em XML e em cards criados por código.
 */
class ProfileAvatarView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
    defStyleAttr: Int = 0,
) : FrameLayout(context, attrs, defStyleAttr) {

    private val image = ShapeableImageView(context).apply {
        layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
        shapeAppearanceModel = ShapeAppearanceModel.builder()
            .setAllCorners(CornerFamily.ROUNDED, 0f)
            .setAllCornerSizes(RelativeCornerSize(0.5f))
            .build()
        scaleType = android.widget.ImageView.ScaleType.CENTER_INSIDE
    }
    private val letter = TextView(context).apply {
        layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
        gravity = Gravity.CENTER
        setTextColor(Color.WHITE)
        textSize = 26f
        setTypeface(typeface, android.graphics.Typeface.BOLD)
        visibility = GONE
    }

    init {
        clipToOutline = true
        addView(image)
        addView(letter)
    }

    fun bind(profile: ViewerProfile?, sizeDp: Int = 96) {
        val density = resources.displayMetrics.density
        val inner = (sizeDp * density * 0.22f).toInt()
        val style = AvatarStyle.of(profile?.avatar.orEmpty())
        val color = ContextCompat.getColor(context, style.color)
        background = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(color)
        }
        letter.text = (profile?.name.orEmpty().trim().take(1).uppercase())

        val photo = profile?.avatarImage
        if (!photo.isNullOrBlank()) {
            image.dispose()
            image.clearColorFilter()
            image.setPadding(0, 0, 0, 0)
            image.scaleType = android.widget.ImageView.ScaleType.CENTER_CROP
            image.load(photo) {
                crossfade(true)
                error(style.icon)
            }
            letter.visibility = GONE
        } else {
            image.dispose()
            image.clearColorFilter()
            image.setPadding(inner, inner, inner, inner)
            image.scaleType = android.widget.ImageView.ScaleType.CENTER_INSIDE
            image.setImageResource(style.icon)
            image.setColorFilter(Color.WHITE)
            letter.visibility = GONE
        }
    }

    fun bind(name: String, avatar: String, avatarImage: String?, sizeDp: Int = 96) {
        bind(
            ViewerProfile(
                id = "",
                name = name,
                avatar = avatar,
                avatarImage = avatarImage,
            ),
            sizeDp,
        )
    }
}
