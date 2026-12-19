package com.jarvis.companion

import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.InputType
import android.util.TypedValue
import android.view.Gravity
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView

/** JARVIS HUD look for the native screens (colours from src/companion/hud.css). Programmatic views only. */
object HudStyle {
    val BG = Color.parseColor("#01060D")
    val PANEL = Color.parseColor("#E6071F30")
    val FIELD = Color.parseColor("#04121F")
    val CYAN = Color.parseColor("#35E6FF")
    val CYAN_FAINT = Color.parseColor("#2935E6FF")
    val CYAN_SOFT = Color.parseColor("#8C35E6FF")
    val TEAL = Color.parseColor("#12A3C0")
    val AMBER = Color.parseColor("#FFA63A")
    val GREEN = Color.parseColor("#5DF2A0")
    val RED = Color.parseColor("#FF4D6D")
    val TEXT = Color.parseColor("#DFF6FF")
    val TEXT_DIM = Color.parseColor("#8FB2C4")
    val TEXT_FAINT = Color.parseColor("#5F8396")

    fun dp(context: Context, value: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), context.resources.displayMetrics).toInt()

    fun rounded(context: Context, fill: Int, stroke: Int, radiusDp: Int = 14, strokeDp: Int = 1) = GradientDrawable().apply {
        setColor(fill)
        cornerRadius = dp(context, radiusDp).toFloat()
        setStroke(dp(context, strokeDp), stroke)
    }

    fun matchWidth(context: Context, bottomDp: Int = 10) = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
    ).apply { bottomMargin = dp(context, bottomDp) }

    /** A panel with a cyan hairline border, like the HUD's glass cards. */
    fun card(context: Context, root: LinearLayout, title: String? = null, subtitle: String? = null): LinearLayout {
        val card = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            background = rounded(context, PANEL, CYAN_FAINT)
            val pad = dp(context, 16)
            setPadding(pad, pad, pad, dp(context, 8))
        }
        if (title != null) card.addView(sectionTitle(context, title), matchWidth(context, 4))
        if (subtitle != null) card.addView(body(context, subtitle, TEXT_DIM), matchWidth(context, 12))
        root.addView(card, matchWidth(context, 14))
        return card
    }

    fun sectionTitle(context: Context, label: String) = TextView(context).apply {
        text = label.uppercase()
        setTextColor(CYAN)
        textSize = 13f
        letterSpacing = 0.18f
        typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
    }

    fun body(context: Context, value: String, color: Int = TEXT, size: Float = 14f) = TextView(context).apply {
        text = value
        setTextColor(color)
        textSize = size
        setLineSpacing(0f, 1.15f)
    }

    fun field(context: Context, root: LinearLayout, label: String, hintText: String, value: String, singleLine: Boolean = true): EditText {
        root.addView(body(context, label, TEXT_DIM, 12f), matchWidth(context, 4))
        val edit = EditText(context).apply {
            hint = hintText
            setText(value)
            textSize = 15f
            setTextColor(TEXT)
            setHintTextColor(TEXT_FAINT)
            background = rounded(context, FIELD, CYAN_FAINT, radiusDp = 10)
            val padH = dp(context, 12)
            val padV = dp(context, 10)
            setPadding(padH, padV, padH, padV)
            if (singleLine) { isSingleLine = true; inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS }
        }
        root.addView(edit, matchWidth(context, 12))
        return edit
    }

    fun button(context: Context, root: LinearLayout, label: String, primary: Boolean = false, onClick: () -> Unit): Button {
        val button = Button(context).apply {
            text = label
            isAllCaps = false
            textSize = 15f
            minHeight = dp(context, 48)
            stateListAnimator = null
            setOnClickListener { onClick() }
        }
        setPrimary(button, primary)
        root.addView(button, matchWidth(context, 8))
        return button
    }

    /** Primary = filled cyan (the one action to take now); secondary = outlined. */
    fun setPrimary(button: Button, primary: Boolean) {
        val context = button.context
        if (primary) {
            button.background = rounded(context, CYAN, CYAN, radiusDp = 10)
            button.setTextColor(BG)
            button.typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
        } else {
            button.background = rounded(context, Color.TRANSPARENT, CYAN_SOFT, radiusDp = 10)
            button.setTextColor(CYAN)
            button.typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.NORMAL)
        }
    }

    /** A rounded status pill; colour shows the state. */
    fun chip(context: Context) = TextView(context).apply {
        textSize = 12f
        letterSpacing = 0.08f
        typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
        gravity = Gravity.CENTER_VERTICAL
        val padH = dp(context, 12)
        val padV = dp(context, 5)
        setPadding(padH, padV, padH, padV)
    }

    fun setChip(chip: TextView, label: String, color: Int) {
        chip.text = "\u25CF  " + label.uppercase()
        chip.setTextColor(color)
        chip.background = rounded(chip.context, (color and 0x00FFFFFF) or 0x22000000, color, radiusDp = 20)
    }
}
