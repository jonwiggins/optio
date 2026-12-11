package dev.optio.core.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import dev.optio.core.ui.theme.OptioTheme
import dev.optio.core.ui.theme.Radius
import dev.optio.core.ui.theme.Spacing
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/**
 * The message field + send button pinned under a chat or log (iOS `ChatComposer`): a capsule field
 * on a quiet fill that grows to six lines, and an accent circular send button that spins while
 * [onSend] runs. [onSend] receives the trimmed text and returns whether it was sent: the text stays
 * in the field until then, so a failed send (network error, 4xx/5xx, closed socket) never loses it
 * (the screen shows the error its usual way). See [remainingAfterSend] for what typing during the
 * send leaves behind.
 *
 * By default the composer keeps its own [ComposerDraft] (saved across recreation) and sends in its
 * own scope. A screen whose send runs in its ViewModel's scope passes a [draft] it owns, made with
 * that scope: rotating or recreating the activity mid-send then neither cancels the clear nor
 * brings back text that was delivered.
 * [autofocus] raises the keyboard on first composition (deep links with `compose=1`). Pads itself
 * for the keyboard and navigation bar ([windowInsets]); place it in a Scaffold's `bottomBar`.
 * Test tags: `composer-field`, `composer-send`.
 */
@Composable
fun ChatComposer(
    onSend: suspend (String) -> Boolean,
    modifier: Modifier = Modifier,
    placeholder: String = "Message",
    enabled: Boolean = true,
    autofocus: Boolean = false,
    draft: ComposerDraft? = null,
    windowInsets: WindowInsets = WindowInsets.ime.union(WindowInsets.navigationBars).only(WindowInsetsSides.Bottom),
) {
    val colors = OptioTheme.colors
    val type = OptioTheme.type
    val scope = rememberCoroutineScope()
    val haptics = LocalHapticFeedback.current
    val ownDraft = rememberSaveable(saver = ComposerDraft.Saver) { ComposerDraft() }
    val state = draft ?: ownDraft
    val text = state.text
    val sending = state.sending
    val focus = remember { FocusRequester() }
    val canSend = state.canSend(enabled)

    LaunchedEffect(autofocus) { if (autofocus) runCatching { focus.requestFocus() } }

    fun send() {
        if (!state.canSend(enabled)) return
        haptics.performHapticFeedback(HapticFeedbackType.Confirm)
        (state.scope ?: scope).launch { state.send(enabled, onSend) }
    }

    Box(modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceContainer)) {
        HorizontalDivider(thickness = Dp.Hairline, color = colors.separator)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .windowInsetsPadding(windowInsets)
                .padding(horizontal = Spacing.l, vertical = Spacing.s),
            verticalAlignment = Alignment.Bottom,
            horizontalArrangement = Arrangement.spacedBy(Spacing.s),
        ) {
            BasicTextField(
                value = text,
                onValueChange = { state.text = it },
                enabled = enabled,
                textStyle = type.body.copy(color = colors.label),
                cursorBrush = SolidColor(colors.accent),
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                maxLines = 6,
                modifier = Modifier
                    .weight(1f)
                    .focusRequester(focus)
                    .testTag("composer-field"),
                decorationBox = { inner ->
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .background(colors.fillTertiary, Radius.bubbleShape)
                            .padding(horizontal = 14.dp, vertical = 9.dp),
                    ) {
                        if (text.isEmpty()) Text(placeholder, style = type.body, color = colors.tertiaryLabel)
                        inner()
                    }
                },
            )
            IconButton(
                onClick = ::send,
                enabled = canSend,
                colors = IconButtonDefaults.filledIconButtonColors(
                    containerColor = MaterialTheme.colorScheme.primary,
                    contentColor = MaterialTheme.colorScheme.onPrimary,
                    disabledContainerColor = colors.tertiaryLabel,
                    disabledContentColor = colors.page,
                ),
                shape = CircleShape,
                modifier = Modifier.size(40.dp).testTag("composer-send"),
            ) {
                if (sending) {
                    CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.onPrimary)
                } else {
                    Icon(Icons.Filled.ArrowUpward, contentDescription = "Send", modifier = Modifier.size(20.dp))
                }
            }
        }
    }
}

/**
 * What stays in the composer once [sent] (the field as it was when Send was pressed) was delivered
 * and the field now holds [now]. The field stays editable while a send is in flight: if it still
 * starts with what was sent, only what was typed after it stays; if the sent words themselves were
 * edited, nothing is removed, since those edits are the person's. A failed send leaves the field as
 * it is.
 */
fun remainingAfterSend(sent: String, now: String): String =
    if (now.startsWith(sent)) now.substring(sent.length).trimStart() else now

/**
 * The composer's text and its send (iOS `ComposerDraft`). The text is cleared only once [send]'s
 * `onSend` reports the message was sent; a failure leaves it as it is. [scope], when set, is where
 * the composer runs the send (a ViewModel's), so the clear outlives the composition.
 */
@Stable
class ComposerDraft(
    val scope: CoroutineScope? = null,
    text: String = "",
) {
    var text by mutableStateOf(text)

    /** A send is in flight: a second tap does nothing until it settles. */
    var sending by mutableStateOf(false)
        private set

    fun canSend(enabled: Boolean = true): Boolean = enabled && !sending && text.isNotBlank()

    /** Hands the trimmed text to [onSend]; true when it was sent (and the text cleared). */
    suspend fun send(
        enabled: Boolean = true,
        onSend: suspend (String) -> Boolean,
    ): Boolean {
        if (!canSend(enabled)) return false
        val typed = text
        sending = true
        val sent =
            try {
                onSend(typed.trim())
            } finally {
                sending = false
            }
        if (sent) text = remainingAfterSend(typed, text)
        return sent
    }

    companion object {
        /** Saves the text of a composer's own draft (it has no scope to save). */
        val Saver: Saver<ComposerDraft, String> = Saver(save = { it.text }, restore = { ComposerDraft(text = it) })
    }
}
