package dev.yanmo.ime

import com.kingzcheung.xime.settings.LayoutKind
import com.kingzcheung.xime.ui.keyboard.KeyboardAspectLimits
import com.kingzcheung.xime.ui.keyboard.LetterKeyboardDefaults
import com.kingzcheung.xime.ui.keyboard.defaultLetterKeyboardSize
import com.kingzcheung.xime.ui.keyboard.protectKeyboardSize
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class YanmoLargeScreenTest {
    @Test
    fun fixedT9MatchesLetterHeightOnNarrowAndWideScreensAndFillsWideWidth() {
        for ((widthDp, heightDp) in listOf(411 to 915, 780 to 830, 1080 to 720)) {
            val englishDefaults = LetterKeyboardDefaults(
                availableHeightDp = heightDp,
                spacingX = null,
                spacingY = null,
                floating = false,
                calibratedMaxCellWidthDp = null,
                maximumHeightDp = heightDp,
            )
            val englishSize = defaultLetterKeyboardSize(widthDp, widthDp, englishDefaults)
            val t9Size = YanmoLargeScreen.resolveUnifiedFixedT9Size(widthDp, englishSize)
            assertEquals("Zero height jump on ${widthDp}x$heightDp", englishSize.height, t9Size.height)
            assertEquals("Full width on ${widthDp}x$heightDp", widthDp, t9Size.width)
            assertEquals(0, t9Size.offsetX)
        }
    }

    @Test
    fun aspectKindMapsEnglishAndWideFixedT9ToAlphabetic() {
        assertEquals(
            LayoutKind.ALPHABETIC,
            YanmoLargeScreen.effectiveAspectLayoutKind(LayoutKind.T9, isAsciiMode = true, availableWidthDp = 411, floating = false),
        )
        assertEquals(
            LayoutKind.ALPHABETIC,
            YanmoLargeScreen.effectiveAspectLayoutKind(LayoutKind.T9, isAsciiMode = false, availableWidthDp = 780, floating = false),
        )
        assertEquals(
            LayoutKind.T9,
            YanmoLargeScreen.effectiveAspectLayoutKind(LayoutKind.T9, isAsciiMode = false, availableWidthDp = 780, floating = true),
        )
        assertEquals(
            LayoutKind.T9,
            YanmoLargeScreen.effectiveAspectLayoutKind(LayoutKind.T9, isAsciiMode = false, availableWidthDp = 411, floating = false),
        )
        assertEquals(
            KeyboardAspectLimits.Letters,
            KeyboardAspectLimits.forLayout(
                YanmoLargeScreen.effectiveAspectLayoutKind(LayoutKind.T9, isAsciiMode = false, availableWidthDp = 780, floating = false)
            ),
        )
        val narrowProtectedT9 = protectKeyboardSize(
            availableWidth = 780,
            requestedWidth = 780,
            requestedHeight = 320,
            offsetX = 0,
            limits = KeyboardAspectLimits.forLayout(LayoutKind.ALPHABETIC),
            customSize = true,
        )
        assertTrue(narrowProtectedT9.width == 780)
    }

    @Test
    fun wideNarrowSchemaMemoryDefaultsAndOverridesWorkIndependently() {
        val availableZh = setOf("t9_pinyin", "rime_ice", "double_pinyin_flypy", "pinyin_14jian")

        // Defaults: narrow -> 9-key, wide -> 26-key
        assertEquals(
            "t9_pinyin",
            YanmoLargeScreen.resolveSchemaForWidth(true, isWide = false, "rime_ice", null, null, availableZh),
        )
        assertEquals(
            "rime_ice",
            YanmoLargeScreen.resolveSchemaForWidth(true, isWide = true, "t9_pinyin", null, null, availableZh),
        )

        // Independent manual overrides per width class
        assertEquals(
            "double_pinyin_flypy",
            YanmoLargeScreen.resolveSchemaForWidth(true, isWide = false, "rime_ice", "double_pinyin_flypy", "t9_pinyin", availableZh),
        )
        assertEquals(
            "t9_pinyin",
            YanmoLargeScreen.resolveSchemaForWidth(true, isWide = true, "rime_ice", "double_pinyin_flypy", "t9_pinyin", availableZh),
        )

        // Disabled mode keeps saved schema unchanged
        assertEquals(
            "t9_pinyin",
            YanmoLargeScreen.resolveSchemaForWidth(false, isWide = true, "t9_pinyin", null, "rime_ice", availableZh),
        )

        // Non-Chinese / unknown schema is left untouched
        assertEquals(
            "japanese",
            YanmoLargeScreen.resolveSchemaForWidth(true, isWide = true, "japanese", null, null, availableZh),
        )
    }
}
