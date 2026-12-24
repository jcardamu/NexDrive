# Despliegue y actualización en 1 clic con Dockge (GHCR)

Con las imágenes precompiladas en **GitHub Container Registry (GHCR)** tu Proxmox **ya no necesita compilar Go ni React** (`git pull` / `--build` ya no son necesarios). Cada vez que haces `git push` a `main`, GitHub Actions compila y publica automáticamente:

- `ghcr.io/jcardamu/nexdrive-backend:latest` *(usada por `backend` y `office-autosleep`)*
- `ghcr.io/jcardamu/nexdrive-worker:latest`
- `ghcr.io/jcardamu/nexdrive-proxy:latest`

---

## 1. Paso único en GitHub (solo la primera vez)

1. Sube los cambios a GitHub:
   ```powershell
   git push origin main
   ```
2. Entra en **GitHub → `jcardamu/NexDrive` → pestaña `Actions`** y espera a que el workflow **`Build and Publish Docker Images`** termine en verde (~3–5 minutos).
3. Entra en **GitHub → tu perfil → `Packages`** y, para cada uno de los 3 paquetes (`nexdrive-backend`, `nexdrive-worker`, `nexdrive-proxy`):
   - **Package settings → Change visibility → Public**

> Una vez públicos, ni tú ni tu padre necesitaréis `docker login` en Proxmox ni en Dockge.

---

## 2. Migrar tu stack actual en Dockge (conservando tus datos y `/mnt/nexdrive`)

Primero libera espacio de compilaciones viejas en la consola de `root@Dockge`:

```bash
docker rmi onlyoffice/documentserver:latest 2>/dev/null || true
docker builder prune -af
docker image prune -f
```

Ahora abre **Dockge → `nexdrive` → Edit**:

1. Sustituye el contenido del YAML por el de [`docker-compose.ghcr.yml`](../docker-compose.ghcr.yml).
2. En el **`.env`** de Dockge, añade estas 3 líneas para seguir usando tu disco grande de 146 GB (y conserva tus `JWT_SECRET`, `APP_ENCRYPTION_KEY`, `POSTGRES_PASSWORD`, etc.):
   ```env
   DATA_STORAGE_PATH=/mnt/nexdrive/storage
   DATA_THUMBNAILS_PATH=/mnt/nexdrive/thumbnails
   DATA_UPLOADS_PATH=/mnt/nexdrive/uploads
   ```
   *(Así ya ni siquiera necesitas `docker-compose.override.yml`. Si lo tenías, puedes renombrarlo o borrarlo después de comprobar que todo arranca bien.)*
3. Pulsa **Save & Deploy**.

### Cómo actualizar a partir de ahora
Cuando subas cambios nuevos a `main` y el workflow de GitHub Actions termine en verde:
- **Dockge → `nexdrive` → botón `Update`**.

Dockge descargará las nuevas imágenes en segundos y recreará los contenedores sin llenar el disco ni congelar tu mini PC.

---

## 3. Instalar NexDrive desde cero en otro Proxmox (p. ej. el de tu padre)

1. Abre **Dockge → `+ Compose`** y pon de nombre `nexdrive`.
2. Pega el contenido de [`docker-compose.ghcr.yml`](../docker-compose.ghcr.yml).
3. En el apartado **`.env`** pega (ajustando IP/puerto, contraseñas y rutas de almacenamiento si usa un disco aparte):
   ```env
   TZ=Europe/Madrid
   APP_PORT=8090
   PUBLIC_URL=http://IP_DEL_SERVIDOR:8090
   COOKIE_SECURE=false

   # Genera valores únicos en consola con:
   #   openssl rand -hex 32
   JWT_SECRET=CAMBIA_POR_64_HEX_ALEATORIOS
   APP_ENCRYPTION_KEY=CAMBIA_POR_64_HEX_ALEATORIOS
   POSTGRES_PASSWORD=CAMBIA_POR_UNA_CONTRASENA_FUERTE

   # Opcional: si guarda los archivos en otro disco montado
   # DATA_STORAGE_PATH=/mnt/nexdrive/storage
   # DATA_THUMBNAILS_PATH=/mnt/nexdrive/thumbnails
   # DATA_UPLOADS_PATH=/mnt/nexdrive/uploads

   # Suite Office (Collabora Online con Auto-Sleep: 0% CPU / 0 MB RAM en reposo)
   ENABLE_OFFICE_SUITE=true
   COMPOSE_PROFILES=office
   OFFICE_AUTOSLEEP=true
   OFFICE_SLEEP_ON_BOOT=true
   OFFICE_IDLE_SHUTDOWN_MINUTES=20
   COLLABORA_SSL_TERMINATION=false
   ```
   *(Si no quiere Office, deja `ENABLE_OFFICE_SUITE=false` y borra `COMPOSE_PROFILES=office`.)*
4. Pulsa **Deploy**.
5. Abre `http://IP_DEL_SERVIDOR:8090` para completar el asistente inicial (`/setup`).
6. Para actualizar en el futuro: **Dockge → `nexdrive` → botón `Update`**.
