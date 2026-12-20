# NexDrive Mobile Build Guide (Android & iOS — Capacitor 6)

Guía paso a paso para compilar, firmar, instalar y configurar la aplicación móvil nativa de **NexDrive** (`com.nexdrive.app`) basada en **Capacitor 6.x**.

---

## 1. Versiones fijadas de Capacitor 6

Todos los paquetes están fijados exactamente en `mobile/package.json` y validados contra `@capacitor/core: ^6.0.0` (Android SDK 34/35 + JDK 17):

| Paquete | Versión | Uso |
| --- | --- | --- |
| `@capacitor/core` / `cli` / `android` / `ios` | `6.2.4` | Runtime y proyectos nativos |
| `@capacitor/app` | `6.0.3` | Deep links (`nexdrive://`), ciclo de vida (`appStateChange`) |
| `@capacitor/browser` | `6.0.6` | Navegador del sistema para OAuth2 + PKCE |
| `@capacitor/camera` | `6.1.3` | Escáner de documentos multipágina |
| `@capacitor/filesystem` | `6.0.4` | Almacenamiento privado offline (`Directory.Data`) |
| `@capacitor/local-notifications` | `6.1.3` | Notificaciones al completar subidas / Share Intent |
| `@capacitor/network` | `6.0.4` | Detección Wi-Fi/móvil y resincronización al reconectar |
| `@capacitor/preferences` | `6.0.4` | Lista multi-servidor y preferencias no sensibles |
| `@capacitor/status-bar` | `6.0.3` | Sincronización tema claro/oscuro en barra de estado |
| `capacitor-secure-storage-plugin` | `0.10.0` | Tokens JWT/refresh y hash de PIN en Android Keystore / iOS Keychain |
| `@capgo/capacitor-native-biometric` | `6.0.4` | Desbloqueo por huella / Face ID |
| `@capacitor-mlkit/barcode-scanning` | `6.2.0` | Escáner QR nativo con control de linterna |

> **Importante:** No actualices `capacitor-secure-storage-plugin` a `0.11+` sin migrar primero a Capacitor 7/9 (incompatibilidad de peer dependencies).

---

## 2. Compilar APK / AAB de Android

### Opción A — Docker (recomendada, reproducible y sin instalar Android Studio)

```bash
# Construye frontend, ejecuta cap sync android y genera el APK debug:
make mobile-apk
```

O directamente con Docker Compose:

```bash
docker compose -f docker/docker-compose.mobile-build.yml run --rm android-builder
```

El APK generado queda en:
```text
mobile/out/nexdrive-debug.apk
```

Para compilar un APK/AAB de **release**:

```bash
docker compose -f docker/docker-compose.mobile-build.yml run --rm android-builder \
  bash -lc "cd /workspace/frontend && npm ci && npm run build && \
            cd /workspace/mobile && npm ci && npx cap sync android && \
            cd /workspace/mobile/android && ./gradlew assembleRelease bundleRelease"
```

### Opción B — Compilación local (JDK 17 + Android Studio / SDK 34-35)

Requisitos:
- Node.js 20+
- JDK 17 (Eclipse Temurin)
- Android SDK Platform 34/35 + Build-Tools 34.0.0/35.0.0

```bash
# 1. Instalar dependencias y compilar frontend web
cd frontend && npm ci && npm run build

# 2. Sincronizar assets y plugins con Android/iOS
cd ../mobile && npm ci && npx cap sync android

# 3. Generar APK debug
cd android && ./gradlew assembleDebug
# Salida: mobile/android/app/build/outputs/apk/debug/app-debug.apk

# O abrir en Android Studio:
cd .. && npx cap open android
```

---

## 3. Firma de APK / AAB para producción

1. Genera tu keystore de firma (guárdalo fuera de Git y haz copia de seguridad):
   ```bash
   keytool -genkey -v \
     -keystore nexdrive-release.keystore \
     -alias nexdrive \
     -keyalg RSA -keysize 4096 -validity 10000
   ```

2. Obtén la huella **SHA-256** del certificado (necesaria para Google OAuth / App Links):
   ```bash
   # Release keystore
   keytool -list -v -keystore nexdrive-release.keystore -alias nexdrive | grep SHA256

   # Debug keystore (pruebas locales)
   keytool -list -v -keystore ~/.android/debug.keystore -alias androiddebugkey -storepass android | grep SHA256
   ```

3. Configura `signingConfigs` en `mobile/android/app/build.gradle` leyendo las contraseñas desde variables de entorno (`KEYSTORE_PATH`, `KEYSTORE_PASSWORD`, `KEY_ALIAS`, `KEY_PASSWORD`) y nunca las subas al repositorio.

---

## 4. Instalar en un teléfono Android

### Mediante ADB (USB o Wi-Fi)

```bash
adb install -r mobile/out/nexdrive-debug.apk
```

### Mediante archivo directo (sideload)

1. Copia `nexdrive-debug.apk` al móvil.
2. Ábrelo desde el gestor de archivos y autoriza *Instalar aplicaciones de orígenes desconocidos*.
3. Al abrir **NexDrive**, introduce la URL de tu servidor (ej. `https://drive.tudominio.es` o `http://192.168.1.20:8080`).

> **Nota HTTP en LAN:** Por seguridad, Android bloquea tráfico HTTP en claro para dominios públicos (`mobile/android/app/src/main/res/xml/network_security_config.xml`). Solo `localhost`, `127.0.0.1`, `10.0.2.2`, `*.local` y `*.lan` permiten HTTP. Si tu servidor usa una IP LAN privada sin HTTPS (ej. `192.168.1.20`), añade `<domain includeSubdomains="false">192.168.1.20</domain>` en dicho bloque antes de compilar.

---

## 5. Configurar OAuth2 (Google Cloud Console y GitHub)

El flujo móvil usa **OAuth2 + PKCE (`S256`)** abriendo el navegador del sistema y volviendo a la app mediante el deep link:
```text
nexdrive://auth/oauth-callback
```

### Google Cloud Console
1. Ve a **APIs y servicios → Credenciales → Crear credenciales → ID de cliente de OAuth 2.0**.
2. Para el servidor web/backend (tipo **Aplicación web**):
   - **URI de redirección autorizado:**
     `https://drive.tudominio.es/api/v1/auth/oauth/google/callback`
3. Copia **Client ID** y **Client Secret** en `.env`:
   ```env
   OAUTH_GOOGLE_CLIENT_ID=...
   OAUTH_GOOGLE_CLIENT_SECRET=...
   ```
4. (Opcional para Android App Links / Google Play Integrity) Registra un cliente Android con:
   - Nombre de paquete: `com.nexdrive.app`
   - Huella digital **SHA-256** obtenida en el paso 3.

### GitHub OAuth Apps
1. Ve a **Settings → Developer settings → OAuth Apps → New OAuth App**.
2. Configura:
   - **Homepage URL:** `https://drive.tudominio.es`
   - **Authorization callback URL:** `https://drive.tudominio.es/api/v1/auth/oauth/github/callback`
3. Copia los valores en `.env`:
   ```env
   OAUTH_GITHUB_CLIENT_ID=...
   OAUTH_GITHUB_CLIENT_SECRET=...
   ```

### Variables móviles recomendadas en el servidor (`.env`)
```env
REQUIRE_2FA_ALL_USERS=true
QR_LOGIN_ENABLED=true
ENABLE_MOBILE_API=true
MOBILE_ALLOWED_ORIGINS=capacitor://localhost,http://localhost,https://localhost
```

---

## 6. Compilar para iOS (requiere macOS + Xcode)

El proyecto iOS base (`mobile/ios/`) ya incluye `Info.plist` con:
- Esquemas URL `nexdrive` y `nexdrive-qr`
- `NSCameraUsageDescription` (QR + escáner de documentos)
- `NSFaceIDUsageDescription` (biometría)
- `NSPhotoLibraryUsageDescription` / `NSPhotoLibraryAddUsageDescription`
- `NSLocalNetworkUsageDescription` + `NSAllowsLocalNetworking`

En un Mac con Xcode 15+ y CocoaPods:

```bash
cd frontend && npm ci && npm run build
cd ../mobile && npm ci && npx cap sync ios
npx cap open ios
```

En Xcode:
1. Selecciona tu **Team** de firma en **Signing & Capabilities**.
2. Añade la capacidad **Keychain Sharing** (si deseas compartir credenciales entre extensiones).
3. Conecta un iPhone o elige un simulador y pulsa **Run** (`⌘R`).

---

## 7. Integración con el frontend web

- `frontend/src/lib/platform.ts`: Puente web/nativo compatible con Phase 0 (sin imports estáticos de `@capacitor/*`, seguro para `vite build`).
- `frontend/src/mobile/MobileShellProvider.tsx`: Envoltorio único para `App.tsx`. Se activa únicamente en Capacitor nativo (`isNativeApp()`), sincroniza barra de estado, safe areas, onboarding multi-servidor, bloqueo PIN/biometría, navegación inferior, FAB, escáner QR, escáner PDF, archivos offline, copia de fotos y Share Intent.
- `frontend/src/lib/platform-native.ts`: Bootstrap opcional para `main.tsx` (`bootstrapNativePlatform()`).

---

## 8. Comandos CLI de rescate de emergencia

Si un administrador o usuario pierde el acceso a su app de 2FA o contraseña, ejecútalos en el servidor (nunca exponen secretos en logs):

### Restablecer 2FA de un usuario
Elimina el secreto TOTP y códigos de recuperación, revoca todas las sesiones y fuerza una nueva inscripción 2FA en el próximo inicio de sesión:

```bash
# Dentro de Docker:
docker compose exec backend ./nexdrive reset-2fa --user admin@tudominio.es

# Binario directo:
./nexdrive reset-2fa --user admin@tudominio.es
```

### Restablecer contraseña de un usuario
Lee la nueva contraseña de forma segura por `stdin` (sin mostrarla en el historial del shell) y **nunca desactiva 2FA**:

```bash
# Dentro de Docker (interactivo o tubería segura):
docker compose exec backend ./nexdrive reset-password --user admin@tudominio.es

# Con --password-stdin:
printf '%s' "$NEW_PASS" | docker compose exec -T backend ./nexdrive reset-password --user admin@tudominio.es --password-stdin
```

Ambos eventos quedan registrados en `security_audit_logs` con severidad `CRITICAL` (`MFA_RESET_CLI` y `PASSWORD_RESET_CLI`).
