package com.eftv.android.ui

import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.ImageButton
import android.widget.TextView
import androidx.core.content.ContextCompat
import androidx.recyclerview.widget.RecyclerView
import com.eftv.android.R
import com.eftv.android.data.ViewerProfile
import com.google.android.material.card.MaterialCardView

/** Grade de perfis com o card "Adicionar perfil" no fim. */
class ProfileAdapter(
    private val onSelect: (ViewerProfile) -> Unit,
    private val onEdit: (ViewerProfile) -> Unit,
    private val onAdd: () -> Unit,
) : RecyclerView.Adapter<RecyclerView.ViewHolder>() {

    private var profiles: List<ViewerProfile> = emptyList()
    private var selectedId: String? = null
    private var showAdd = false

    fun submit(
        profiles: List<ViewerProfile>,
        selectedId: String?,
        showAdd: Boolean,
    ) {
        this.profiles = profiles
        this.selectedId = selectedId
        this.showAdd = showAdd
        notifyDataSetChanged()
    }

    override fun getItemCount(): Int = profiles.size + if (showAdd) 1 else 0

    override fun getItemViewType(position: Int): Int =
        if (position >= profiles.size) TYPE_ADD else TYPE_PROFILE

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): RecyclerView.ViewHolder {
        val inflater = LayoutInflater.from(parent.context)
        return if (viewType == TYPE_ADD) {
            AddHolder(inflater.inflate(R.layout.item_profile_add, parent, false))
        } else {
            ProfileHolder(inflater.inflate(R.layout.item_profile, parent, false))
        }
    }

    override fun onBindViewHolder(holder: RecyclerView.ViewHolder, position: Int) {
        if (holder is ProfileHolder) holder.bind(profiles[position])
        else if (holder is AddHolder) holder.bind()
    }

    private inner class ProfileHolder(view: View) : RecyclerView.ViewHolder(view) {
        private val card = view as MaterialCardView
        private val avatar = view.findViewById<ProfileAvatarView>(R.id.profileAvatar)
        private val name = view.findViewById<TextView>(R.id.profileName)
        private val active = view.findViewById<TextView>(R.id.profileActive)
        private val edit = view.findViewById<ImageButton>(R.id.profileEdit)

        fun bind(profile: ViewerProfile) {
            avatar.bind(profile)
            name.text = profile.name
            val isActive = profile.id == selectedId
            active.visibility = if (isActive) View.VISIBLE else View.GONE
            card.strokeWidth = if (isActive) {
                (2 * card.resources.displayMetrics.density).toInt()
            } else {
                (1 * card.resources.displayMetrics.density).toInt()
            }
            card.strokeColor = ContextCompat.getColor(
                card.context,
                if (isActive) R.color.primary else R.color.outline_variant,
            )
            card.contentDescription = profile.name
            card.setOnClickListener { onSelect(profile) }
            card.setOnLongClickListener {
                onEdit(profile)
                true
            }
            edit.setOnClickListener { onEdit(profile) }
        }
    }

    private inner class AddHolder(view: View) : RecyclerView.ViewHolder(view) {
        fun bind() {
            itemView.contentDescription = itemView.context.getString(R.string.profiles_add)
            itemView.setOnClickListener { onAdd() }
        }
    }

    private companion object {
        const val TYPE_PROFILE = 0
        const val TYPE_ADD = 1
    }
}
