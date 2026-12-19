export interface OnlyOfficeDocEditor {
  destroyEditor?: () => void;
  downloadAs?: (format?: string) => void;
  requestEditRights?: () => void;
  showMessage?: (message: string) => void;
}

export interface OnlyOfficeDocsAPI {
  DocEditor: new (placeholderId: string, config: Record<string, unknown>) => OnlyOfficeDocEditor;
}

declare global {
  interface Window {
    DocsAPI?: OnlyOfficeDocsAPI;
  }
}

const loadingPromises = new Map<string, Promise<OnlyOfficeDocsAPI>>();

/**
 * Dynamically injects ONLYOFFICE api.js ONLY when the user opens an Office
 * file while the suite is enabled & ready. Guarantees zero requests in Mode OFF.
 */
export function loadOnlyOfficeApi(apiJsUrl: string): Promise<OnlyOfficeDocsAPI> {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('ONLYOFFICE requiere un navegador web'));
  }

  if (window.DocsAPI?.DocEditor) {
    return Promise.resolve(window.DocsAPI);
  }

  // Only allow same-origin relative paths (defense in depth against untrusted URLs)
  const safeUrl = apiJsUrl.startsWith('/') ? apiJsUrl : '/office/web-apps/apps/api/documents/api.js';

  const existing = loadingPromises.get(safeUrl);
  if (existing) return existing;

  const promise = new Promise<OnlyOfficeDocsAPI>((resolve, reject) => {
    const existingScript = document.querySelector<HTMLScriptElement>(
      `script[data-nexdrive-onlyoffice="${safeUrl}"]`
    );

    const handleLoad = () => {
      if (window.DocsAPI?.DocEditor) {
        resolve(window.DocsAPI);
      } else {
        loadingPromises.delete(safeUrl);
        reject(new Error('El script de ONLYOFFICE no expuso DocsAPI.DocEditor'));
      }
    };

    const handleError = () => {
      loadingPromises.delete(safeUrl);
      reject(new Error('No se pudo cargar la API de ONLYOFFICE. Comprueba que la suite esté iniciada.'));
    };

    if (existingScript) {
      existingScript.addEventListener('load', handleLoad, { once: true });
      existingScript.addEventListener('error', handleError, { once: true });
      return;
    }

    const script = document.createElement('script');
    script.src = safeUrl;
    script.async = true;
    script.defer = true;
    script.dataset.nexdriveOnlyoffice = safeUrl;
    script.addEventListener('load', handleLoad, { once: true });
    script.addEventListener('error', handleError, { once: true });
    document.head.appendChild(script);
  });

  loadingPromises.set(safeUrl, promise);
  return promise;
}

export function resetOnlyOfficeLoaderForTests(): void {
  loadingPromises.clear();
}
