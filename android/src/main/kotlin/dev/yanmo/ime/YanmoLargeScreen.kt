package dev.yanmo.ime

import android.content.Context
import android.content.SharedPreferences
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.kingzcheung.xime.settings.InputLanguage
import com.kingzcheung.xime.settings.InputMode
import com.kingzcheung.xime.settings.LayoutKind
import com.kingzcheung.xime.settings.SchemaInfo
import com.kingzcheung.xime.ui.keyboard.KeyButton
import com.kingzcheung.xime.ui.keyboard.KeyVisualPolicy
import com.kingzcheung.xime.ui.keyboard.KeyboardGridBottomMargin
import com.kingzcheung.xime.ui.keyboard.KeyboardKeySpacingScope
import com.kingzcheung.xime.ui.keyboard.LocalKeyCornerRadius
import com.kingzcheung.xime.ui.keyboard.LocalKeyVisualPadding
import com.kingzcheung.xime.ui.keyboard.ProtectedKeyboardSize

/**
 * 大屏（折叠屏展开 / 平板，screenWidthDp >= 600dp）九键布局、宽窄屏独立记忆及中英同高策略。
 *
 * 保持核心策略为纯函数，便于直接 JVM 单测核验；Compose 组件与 SharedPreferences 状态集中在本文件。
 */
internal object YanmoLargeScreen {
    const val WIDE_SCREEN_MIN_DP = 600
    const val WIDE_T9_MAIN_WEIGHT = 0.62f
    const val WIDE_T9_PAD_WEIGHT = 0.38f
    const val DEFAULT_NARROW_CHINESE_SCHEMA = "t9_pinyin"
    const val DEFAULT_WIDE_CHINESE_SCHEMA = "rime_ice"

    fun isWideScreen(widthDp: Int): Boolean = widthDp >= WIDE_SCREEN_MIN_DP

    /**
     * 英文态（isAsciiMode）或大屏固定九键统一走 ALPHABETIC 比例策略，
     * 避免中文九键切到英文 26 键时高宽比钳制突变造成窗口高度跳动。
     */
    fun effectiveAspectLayoutKind(
        profileKind: LayoutKind,
        isAsciiMode: Boolean,
        availableWidthDp: Int,
        floating: Boolean,
    ): LayoutKind = when {
        isAsciiMode -> LayoutKind.ALPHABETIC
        !floating && profileKind == LayoutKind.T9 && isWideScreen(availableWidthDp) -> LayoutKind.ALPHABETIC
        else -> profileKind
    }

    /** 固定（非悬浮）九键默认高度与同屏 26 键 / 英文对齐；大屏及全宽默认铺满可用宽度。 */
    fun resolveUnifiedFixedT9Size(
        availableWidthDp: Int,
        baselineLetterSize: ProtectedKeyboardSize,
    ): ProtectedKeyboardSize = ProtectedKeyboardSize(
        width = availableWidthDp.coerceAtLeast(1),
        height = baselineLetterSize.height,
        offsetX = 0,
    )

    fun resolveSchemaForWidth(
        enabled: Boolean,
        isWide: Boolean,
        savedSchema: String,
        narrowSlot: String?,
        wideSlot: String?,
        availableChineseKeyboardIds: Set<String>,
    ): String {
        if (!enabled || savedSchema !in availableChineseKeyboardIds) return savedSchema
        val slot = if (isWide) wideSlot else narrowSlot
        val defaultTarget = if (isWide) DEFAULT_WIDE_CHINESE_SCHEMA else DEFAULT_NARROW_CHINESE_SCHEMA
        return slot?.takeIf { it in availableChineseKeyboardIds }
            ?: defaultTarget.takeIf { it in availableChineseKeyboardIds }
            ?: savedSchema
    }
}

internal object YanmoLargeScreenPrefs {
    private const val PREFS_NAME = "yanmo-layout"
    private const val KEY_WIDE_NARROW_MEMORY = "wide_narrow_layout_memory"
    private const val KEY_NARROW_ZH_SLOT = "layout_slot_narrow_zh"
    private const val KEY_WIDE_ZH_SLOT = "layout_slot_wide_zh"
    private const val KEY_T9_DOCK_RIGHT = "t9_wide_dock_right"
    private const val KEY_T9_PAD_SYMBOLS = "t9_wide_pad_symbols"

    var stateVersion by mutableIntStateOf(0)
        private set

    private fun prefs(context: Context): SharedPreferences =
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun isWideNarrowMemoryEnabled(context: Context): Boolean =
        prefs(context).getBoolean(KEY_WIDE_NARROW_MEMORY, true)

    fun setWideNarrowMemoryEnabled(context: Context, enabled: Boolean) {
        prefs(context).edit().putBoolean(KEY_WIDE_NARROW_MEMORY, enabled).apply()
        stateVersion++
    }

    fun isT9DockRight(context: Context): Boolean =
        prefs(context).getBoolean(KEY_T9_DOCK_RIGHT, true)

    fun setT9DockRight(context: Context, dockRight: Boolean) {
        prefs(context).edit().putBoolean(KEY_T9_DOCK_RIGHT, dockRight).apply()
        stateVersion++
    }

    fun isT9PadSymbols(context: Context): Boolean =
        prefs(context).getBoolean(KEY_T9_PAD_SYMBOLS, false)

    fun setT9PadSymbols(context: Context, symbols: Boolean) {
        prefs(context).edit().putBoolean(KEY_T9_PAD_SYMBOLS, symbols).apply()
        stateVersion++
    }

    fun recordExplicitChineseSchema(context: Context, isWide: Boolean, schemaId: String) {
        if (schemaId.isBlank() || !isWideNarrowMemoryEnabled(context)) return
        val key = if (isWide) KEY_WIDE_ZH_SLOT else KEY_NARROW_ZH_SLOT
        prefs(context).edit().putString(key, schemaId).apply()
        stateVersion++
    }

    fun preparedSchema(context: Context, savedSchema: String, entries: List<SchemaInfo>): String {
        if (!isWideNarrowMemoryEnabled(context)) return savedSchema
        val chineseIds = entries
            .filter { it.profile.mode == InputMode.KEYBOARD && it.profile.language == InputLanguage.CHINESE }
            .mapTo(mutableSetOf()) { it.schemaId }
        if (savedSchema !in chineseIds) return savedSchema
        val store = prefs(context)
        val isWide = YanmoLargeScreen.isWideScreen(context.resources.configuration.screenWidthDp)
        return YanmoLargeScreen.resolveSchemaForWidth(
            enabled = true,
            isWide = isWide,
            savedSchema = savedSchema,
            narrowSlot = store.getString(KEY_NARROW_ZH_SLOT, null),
            wideSlot = store.getString(KEY_WIDE_ZH_SLOT, null),
            availableChineseKeyboardIds = chineseIds,
        )
    }
}

private val WIDE_T9_NUMPAD_ROWS = listOf(
    listOf("1", "2", "3"),
    listOf("4", "5", "6"),
    listOf("7", "8", "9"),
)

private val WIDE_T9_SYMBOL_ROWS = listOf(
    listOf("，", "。", "？"),
    listOf("！", "、", "："),
    listOf("；", "（", "）"),
)

/** 大屏固定九键的伴随扩展区（数字小键盘 / 常用标点 + 一键左右换边），与九键四行等高对齐。 */
@Composable
internal fun YanmoWideT9CompanionPad(
    dockRight: Boolean,
    showSymbols: Boolean,
    onCommitText: (String) -> Unit,
    onToggleDockSide: () -> Unit,
    onTogglePadMode: () -> Unit,
    onPressDown: ((String) -> Unit)? = null,
    keyBackgroundColor: Color,
    keyTextColor: Color,
    specialKeyBackgroundColor: Color,
    specialKeyTextColor: Color,
    keyCornerRadius: Dp,
    shadowEnabled: Boolean,
    shadowElevation: Dp,
    shadowShapeRadius: Dp,
    keySpacingX: Dp? = null,
    keySpacingY: Dp? = null,
    modifier: Modifier = Modifier,
) {
    val rows = if (showSymbols) WIDE_T9_SYMBOL_ROWS else WIDE_T9_NUMPAD_ROWS
    val centerBottomKey = if (showSymbols) "……" else "0"
    val modeToggleLabel = if (showSymbols) "123" else "标点"
    val swapLabel = if (dockRight) "移左" else "移右"

    KeyboardKeySpacingScope(
        modifier = modifier.testTag("yanmo-t9-companion-pad"),
        columns = 3f,
        rows = 4f,
        horizontalInset = 0.dp,
        policy = KeyVisualPolicy.T9Pinyin,
        allowShrink = false,
        applyGutter = false,
        growthSpacing = keySpacingX?.value to keySpacingY?.value,
    ) { bodyModifier ->
        CompositionLocalProvider(
            LocalKeyCornerRadius provides keyCornerRadius,
            LocalKeyVisualPadding provides PaddingValues(
                horizontal = keySpacingX ?: 2.dp,
                vertical = keySpacingY ?: 2.dp,
            ),
        ) {
            Column(
                modifier = bodyModifier
                    .fillMaxSize()
                    .padding(bottom = KeyboardGridBottomMargin),
            ) {
                rows.forEach { rowKeys ->
                    Row(modifier = Modifier.fillMaxWidth().weight(1f)) {
                        rowKeys.forEach { token ->
                            KeyButton(
                                text = token,
                                onClick = { onCommitText(token) },
                                onPress = { onPressDown?.invoke(token) },
                                backgroundColor = keyBackgroundColor,
                                textColor = keyTextColor,
                                modifier = Modifier.fillMaxHeight().weight(1f),
                                fontSize = if (showSymbols) 17.sp else 18.sp,
                                shadowEnabled = shadowEnabled,
                                shadowElevation = shadowElevation,
                                shadowShapeRadius = shadowShapeRadius,
                            )
                        }
                    }
                }
                Row(modifier = Modifier.fillMaxWidth().weight(1f)) {
                    KeyButton(
                        text = swapLabel,
                        onClick = onToggleDockSide,
                        onPress = { onPressDown?.invoke("dock_swap") },
                        backgroundColor = specialKeyBackgroundColor,
                        textColor = specialKeyTextColor,
                        modifier = Modifier.fillMaxHeight().weight(1f).testTag("yanmo-t9-dock-swap"),
                        fontSize = 14.sp,
                        shadowEnabled = shadowEnabled,
                        shadowElevation = shadowElevation,
                        shadowShapeRadius = shadowShapeRadius,
                    )
                    KeyButton(
                        text = centerBottomKey,
                        onClick = { onCommitText(centerBottomKey) },
                        onPress = { onPressDown?.invoke(centerBottomKey) },
                        backgroundColor = keyBackgroundColor,
                        textColor = keyTextColor,
                        modifier = Modifier.fillMaxHeight().weight(1f),
                        fontSize = if (showSymbols) 16.sp else 18.sp,
                        shadowEnabled = shadowEnabled,
                        shadowElevation = shadowElevation,
                        shadowShapeRadius = shadowShapeRadius,
                    )
                    KeyButton(
                        text = modeToggleLabel,
                        onClick = onTogglePadMode,
                        onPress = { onPressDown?.invoke("pad_mode") },
                        backgroundColor = specialKeyBackgroundColor,
                        textColor = specialKeyTextColor,
                        modifier = Modifier.fillMaxHeight().weight(1f).testTag("yanmo-t9-pad-mode"),
                        fontSize = 14.sp,
                        shadowEnabled = shadowEnabled,
                        shadowElevation = shadowElevation,
                        shadowShapeRadius = shadowShapeRadius,
                    )
                }
            }
        }
    }
}
