# Sketch & Colour Studio

A responsive desktop and mobile sketching studio for tracing photographs, generating outlines, colouring regions, and exporting artwork.

## Features

- Photo upload, camera capture, drag-and-drop, and clipboard paste
- Real pixel-level Sobel sketch and line-art generation
- Pencil, line-art, cartoon, detailed, monochrome, and colouring modes
- Flood-fill colouring with generated-outline barriers
- Pencil, pen, brush, eraser, eyedropper, shapes, and pan tools
- Independent reference, fill, sketch, and outline layers
- Layer visibility, opacity, locking, undo, and redo
- Local project save and reopen
- PNG/JPG export at 1x or 2x resolution
- Desktop and mobile layouts
- Capacitor Android application

## Development

```bash
npm install
npm run dev
```

Open the URL printed by Vite. The application runs entirely in the browser and stores projects in localStorage.

## Production web build

```bash
npm run build
npm run preview
```

The deployable static site is in `dist/`.

## Android build

```bash
npm run build
npx cap sync android
npx cap open android
```

To build a release APK from the terminal:

```bash
cd android
./gradlew assembleDebug
./gradlew assembleRelease
```

The generated APKs are in `android/app/build/outputs/apk/debug/` and `android/app/build/outputs/apk/release/`.
