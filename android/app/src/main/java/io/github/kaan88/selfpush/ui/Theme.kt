package io.github.kaan88.selfpush.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp

// The same colours as the extension and the web client (extension/static/common.css).
private val Light = lightColorScheme(
    primary = Color(0xFFB4232A),
    onPrimary = Color.White,
    primaryContainer = Color(0xFFFBE9E8),
    onPrimaryContainer = Color(0xFF5C0B10),
    secondary = Color(0xFF775653),
    onSecondary = Color.White,
    secondaryContainer = Color(0xFFF6E4E1),
    onSecondaryContainer = Color(0xFF2C1513),
    tertiary = Color(0xFF6E5D2E),
    background = Color(0xFFF7F5F4),
    onBackground = Color(0xFF1C1B1F),
    surface = Color(0xFFF7F5F4),
    onSurface = Color(0xFF1C1B1F),
    surfaceVariant = Color(0xFFF0EBEA),
    onSurfaceVariant = Color(0xFF67626A),
    surfaceContainerLowest = Color.White,
    surfaceContainerLow = Color.White,
    surfaceContainer = Color(0xFFF3EEED),
    surfaceContainerHigh = Color(0xFFEDE8E7),
    surfaceContainerHighest = Color(0xFFE7E1E0),
    outline = Color(0xFFCFC8C6),
    outlineVariant = Color(0xFFE4DFDD),
    error = Color(0xFFC4161C),
    errorContainer = Color(0xFFFFDAD6),
    onErrorContainer = Color(0xFF410002),
)

private val Dark = darkColorScheme(
    primary = Color(0xFFE5484D),
    onPrimary = Color.White,
    primaryContainer = Color(0xFF3A1E20),
    onPrimaryContainer = Color(0xFFFFDAD8),
    secondary = Color(0xFFE7BDB8),
    onSecondary = Color(0xFF442927),
    secondaryContainer = Color(0xFF3A2C2B),
    onSecondaryContainer = Color(0xFFFFDAD6),
    tertiary = Color(0xFFDCC48C),
    background = Color(0xFF121113),
    onBackground = Color(0xFFECE7EA),
    surface = Color(0xFF121113),
    onSurface = Color(0xFFECE7EA),
    surfaceVariant = Color(0xFF262329),
    onSurfaceVariant = Color(0xFFA29CA3),
    surfaceContainerLowest = Color(0xFF0D0C0E),
    surfaceContainerLow = Color(0xFF1D1B1E),
    surfaceContainer = Color(0xFF211F23),
    surfaceContainerHigh = Color(0xFF29262B),
    surfaceContainerHighest = Color(0xFF332F35),
    outline = Color(0xFF4A4550),
    outlineVariant = Color(0xFF34303A),
    error = Color(0xFFFF6B6B),
    errorContainer = Color(0xFF5C1A1A),
    onErrorContainer = Color(0xFFFFDAD6),
)

private val AppShapes = Shapes(
    extraSmall = RoundedCornerShape(8.dp),
    small = RoundedCornerShape(12.dp),
    medium = RoundedCornerShape(16.dp),
    large = RoundedCornerShape(20.dp),
    extraLarge = RoundedCornerShape(28.dp),
)

@Composable
fun SelfpushTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = if (isSystemInDarkTheme()) Dark else Light, shapes = AppShapes, content = content)
}
