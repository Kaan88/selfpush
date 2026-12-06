# selfpush icon set

A broad upward-right arrow leaving an open rounded-square cradle. The icon uses two closed filled shapes, generous clear space, and softly rounded outer corners. There is no lettering, embedded raster image, filter, shadow, or fine security detail in the SVG assets.

## Files

| Purpose | File |
| --- | --- |
| Browser master | browser/selfpush-browser.svg |
| Optically adjusted 16 px version | browser/selfpush-browser-16.svg |
| Ready-to-use browser PNGs | browser/selfpush-16.png, selfpush-32.png, selfpush-48.png, selfpush-128.png |
| Browser manifest fragment | browser/manifest-icons.json |
| Adaptive background | android/selfpush-background.svg |
| Adaptive foreground | android/selfpush-foreground.svg |
| Adaptive monochrome | android/selfpush-monochrome.svg |
| Native Android resources | android/res/ |
| Notification | notification/selfpush-notification.svg and selfpush-notification-24.png |
| Play Store / F-Droid listing | listing/selfpush-store-512.png |
| Editable square listing source | listing/selfpush-store.svg |
| Rounded 512 px preview | preview/selfpush-preview-512.png |
| Dark background variant | variants/selfpush-dark.svg and selfpush-dark-512.png |
| Visual overview | preview/selfpush-icon-sheet.png |

## Colour and geometry

- Background: one diagonal linear gradient, #E5484D at the top left to #B4232A at the bottom right.
- Symbol: #FFF5F3; notification and monochrome source: #FFFFFF.
- Dark alternative: solid #1F1315 with the same off-white symbol.
- The coral accent is reserved; it is not added to the required two-stop gradient.
- Browser master: 64-unit viewBox, 128 px intrinsic size; outer tile radius 14 units. The region outside the tile is transparent.
- The 16 px drawing uses a 2 px cradle with aligned horizontal and vertical edges, a shorter arrow tail, and at least 1 px geometric clearance at the closest opening. Use this drawing for 16 px; use the master for 32 px and larger.
- All production SVG symbol shapes are closed filled paths. No outlined stroke conversion is needed.

## Android

All three adaptive SVG layers use a 108 × 108 canvas. The background fills the canvas. The foreground and monochrome use identical geometry on transparency. Their symbol bounds are x = 30–78 and y = 30–78, a centered 48 × 48 box. The entire silhouette also fits within the central circle of diameter 66, with a maximum geometric radius of approximately 32.765. Do not add an outer mask to these layers.

The native resource folder includes VectorDrawable XML files, API 26 adaptive wrappers, API 33 themed wrappers, and legacy launcher PNGs for mdpi, hdpi, xhdpi, xxhdpi and xxxhdpi. Merge its contents into your module's res folder. It uses unique selfpush names to avoid replacing unrelated resources. The themed wrapper requires compileSdk 33 or later.

Set the application's icon to:

~~~xml
android:icon="@mipmap/ic_launcher_selfpush"
~~~

If the manifest already contains android:roundIcon, point it at the same resource. The system applies its launcher mask. Use @drawable/ic_selfpush_notification as the small notification icon. It is a white-only 24 dp vector with approximately 2 dp outer padding. SVGs are editable sources; use the supplied XML resources in Android.

The resources have been parsed and the artwork rasterized and inspected. They have not been compiled inside an app project or tested on a device.

## Browser extension

Copy the four browser PNGs into your extension's icons directory and merge the provided manifest fragment into the existing manifest. Change the paths if you choose a different folder. The PNGs are ready to use; the SVG sources remain available for editing.

## Store upload and preview

Use listing/selfpush-store-512.png for the Play upload. It is a full-square, 512 × 512, 8-bit-per-channel RGBA PNG in sRGB with an opaque background and no baked corner mask or drop shadow. Google Play applies its own rounding. Use the same file for F-Droid listing artwork; with the Fastlane metadata layout it becomes metadata/en-US/images/icon.png (or the equivalent locale folder).

The rounded preview and dark preview are separate visual assets with transparent outer corners. They are not the Google Play upload file. The overview sheet includes labels and sample masks for review only; the icon assets contain no visible text or masks beyond the browser tile.

## References

- [Android adaptive icons](https://developer.android.com/develop/ui/compose/system/icon_design_adaptive)
- [Android safe-zone guidance](https://developer.android.com/codelabs/basic-android-kotlin-compose-training-change-app-icon)
- [Google Play icon specifications](https://developer.android.com/distribute/google-play/resources/icon-design-specifications)
- [F-Droid graphics and metadata](https://f-droid.org/docs/All_About_Descriptions_Graphics_and_Screenshots/)

Created 2026-12-07. Final deliverables are editable vectors and deterministic exports; the generated concept image is not embedded in them.
