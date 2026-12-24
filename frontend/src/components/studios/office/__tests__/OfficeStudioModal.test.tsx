// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '@/api/client';
import { OfficeStudioModal } from '@/components/studios/office/OfficeStudioModal';
import { serializeWopiMessage } from '@/components/studios/office/officeScriptLoader';
import { useCapabilitiesStore } from '@/stores/capabilitiesStore';
import { useOfficeStore } from '@/stores/officeStore';
import type { CapabilitiesResponse, DriveNode, OfficeEditorConfigResponse } from '@/types/api';

// Enable React 18 act() environment flag for jsdom tests
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SAMPLE_NODE: DriveNode = {
  id: 'node-office-1',
  name: 'Informe.docx',
  is_folder: false,
  mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  size_bytes: 2048,
  parent_id: null,
  space_id: 'space-1',
  thumbnail_status: 'none',
  is_starred: false,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

const SLEEPING_CAPS: CapabilitiesResponse = {
  office_enabled: true,
  office_ready: false,
  office_starting: false,
  office_sleeping: true,
  office_autosleep: true,
  office_extensions: ['docx', 'xlsx', 'pptx'],
  markdown_editor_enabled: true,
  pdf_studio_enabled: true,
  image_studio_enabled: true,
  converter_enabled: true,
  antivirus_enabled: false,
};

const READY_CAPS: CapabilitiesResponse = {
  ...SLEEPING_CAPS,
  office_ready: true,
  office_sleeping: false,
};

const SAMPLE_CONFIG: OfficeEditorConfigResponse = {
  document_key: 'doc-key-1',
  action_url: '/office/browser/abc123/cool.html?WOPISrc=http%3A%2F%2Fapp%3A8080%2Fapi%2Fv1%2Fwopi%2Ffiles%2Fnode-office-1',
  wopi_access_token: 'wopi-token-secret',
  wopi_access_token_ttl: 1800000000000,
  can_edit: true,
  version_number: 3,
  active_editors: [],
};

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('OfficeStudioModal wake, retry, iframe onLoad, and App_LoadingStatus', () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;
  let formSubmitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    useCapabilitiesStore.getState().resetCapabilities();
    useOfficeStore.setState({ activeEditorsByNode: {}, saveStateByNode: {} });
    formSubmitSpy = vi
      .spyOn(HTMLFormElement.prototype, 'submit')
      .mockImplementation(() => {});
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
    formSubmitSpy.mockRestore();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const renderModal = async (
    extraProps: Partial<React.ComponentProps<typeof OfficeStudioModal>> = {}
  ) => {
    await act(async () => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(OfficeStudioModal, {
            node: SAMPLE_NODE,
            canEdit: true,
            onClose: vi.fn(),
            ...extraProps,
          })
        )
      );
    });
    await flushMicrotasks();
  };

  it('surfaces non-503 wake errors inside the waking panel, keeps polling, and clears on retry/ready', async () => {
    useCapabilitiesStore.getState().setCapabilities(SLEEPING_CAPS);

    const wakeSpy = vi
      .spyOn(api, 'wakeOfficeSuite')
      .mockRejectedValueOnce(new ApiError(502, 'BAD_GATEWAY', 'Docker proxy no disponible'))
      .mockResolvedValueOnce({
        enabled: true,
        ready: false,
        starting: true,
        sleeping: false,
        autosleep_enabled: true,
        status: 'starting',
        supported_extensions: ['docx', 'xlsx', 'pptx'],
      });

    const capsSpy = vi
      .spyOn(api, 'getCapabilities')
      .mockResolvedValue(SLEEPING_CAPS);

    await renderModal();

    expect(wakeSpy).toHaveBeenCalledTimes(1);
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Docker proxy no disponible');

    // Polling continues every 3s even after a wake error
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    await flushMicrotasks();
    expect(capsSpy.mock.calls.length).toBeGreaterThanOrEqual(2);

    // Clicking "Reintentar ahora" resets wake guard, clears wakeError, re-triggers wakeOfficeSuite, and fetches capabilities
    const retryBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Reintentar ahora')
    );
    expect(retryBtn).toBeTruthy();

    capsSpy.mockResolvedValueOnce(READY_CAPS);
    const configSpy = vi
      .spyOn(api, 'getOfficeConfig')
      .mockResolvedValue(SAMPLE_CONFIG);

    await act(async () => {
      retryBtn!.click();
    });
    await flushMicrotasks();

    expect(wakeSpy).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(configSpy).toHaveBeenCalledTimes(1);
  });

  it('does not show wakeError when wake returns 503 OFFICE_STARTING', async () => {
    useCapabilitiesStore.getState().setCapabilities(SLEEPING_CAPS);

    vi.spyOn(api, 'wakeOfficeSuite').mockRejectedValue(
      new ApiError(503, 'OFFICE_STARTING', 'Office starting')
    );
    vi.spyOn(api, 'getCapabilities').mockResolvedValue(SLEEPING_CAPS);

    await renderModal();

    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('Despertando Office Studio…');
  });

  it('re-triggers public wake via getPublicOfficeConfig on Reintentar ahora', async () => {
    useCapabilitiesStore.getState().setCapabilities(SLEEPING_CAPS);

    const publicConfigSpy = vi
      .spyOn(api, 'getPublicOfficeConfig')
      .mockRejectedValueOnce(new ApiError(500, 'SERVER_ERROR', 'Error despertando público'))
      .mockRejectedValueOnce(new ApiError(503, 'OFFICE_STARTING', 'Starting'));
    vi.spyOn(api, 'getCapabilities').mockResolvedValue(SLEEPING_CAPS);

    await renderModal({
      canEdit: false,
      publicShareToken: 'pub-tok-1',
      publicAccessToken: 'acc-tok-1',
    });

    expect(publicConfigSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Error despertando público'
    );

    const retryBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Reintentar ahora')
    );
    await act(async () => {
      retryBtn!.click();
    });
    await flushMicrotasks();

    expect(publicConfigSpy).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('resets wakeRequestedRef when loadConfig receives 503 so wake re-triggers if Collabora went back to sleep', async () => {
    useCapabilitiesStore.getState().setCapabilities(READY_CAPS);

    vi.spyOn(api, 'getOfficeConfig').mockRejectedValueOnce(
      new ApiError(503, 'OFFICE_STARTING', 'Went back to sleep')
    );
    vi.spyOn(api, 'getCapabilities').mockResolvedValue(SLEEPING_CAPS);
    const wakeSpy = vi.spyOn(api, 'wakeOfficeSuite').mockResolvedValue({
      enabled: true,
      ready: false,
      starting: true,
      sleeping: false,
      autosleep_enabled: true,
      status: 'starting',
      supported_extensions: ['docx', 'xlsx', 'pptx'],
    });

    await renderModal();

    expect(wakeSpy).toHaveBeenCalledTimes(1);
  });

  it('posts Host_PostmessageReady on iframe onLoad and clears overlay after 4000ms courtesy timer', async () => {
    useCapabilitiesStore.getState().setCapabilities(READY_CAPS);
    vi.spyOn(api, 'getOfficeConfig').mockResolvedValue(SAMPLE_CONFIG);

    await renderModal();

    expect(formSubmitSpy).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Cargando Collabora Online...');

    const iframe = container.querySelector('iframe') as HTMLIFrameElement;
    expect(iframe).toBeTruthy();

    const postMessageMock = vi.fn();
    Object.defineProperty(iframe, 'contentWindow', {
      configurable: true,
      value: { postMessage: postMessageMock },
    });

    await act(async () => {
      iframe.dispatchEvent(new Event('load'));
    });

    expect(postMessageMock).toHaveBeenCalledTimes(1);
    const [sentPayload, sentOrigin] = postMessageMock.mock.calls[0];
    expect(JSON.parse(sentPayload).MessageId).toBe('Host_PostmessageReady');
    expect(sentOrigin).toBe(window.location.origin);

    // Still showing overlay before 4000ms
    await act(async () => {
      vi.advanceTimersByTime(3900);
    });
    expect(container.textContent).toContain('Cargando Collabora Online...');

    // Courtesy timer fires at 4000ms and clears overlay
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(container.textContent).not.toContain('Cargando Collabora Online...');
  });

  it('handles App_LoadingStatus interactive states and Failed error state with Retry', async () => {
    useCapabilitiesStore.getState().setCapabilities(READY_CAPS);
    vi.spyOn(api, 'getOfficeConfig').mockResolvedValue(SAMPLE_CONFIG);

    await renderModal();

    const iframe = container.querySelector('iframe') as HTMLIFrameElement;
    const postMessageMock = vi.fn();
    const fakeWindow = { postMessage: postMessageMock };
    Object.defineProperty(iframe, 'contentWindow', {
      configurable: true,
      value: fakeWindow,
    });

    // Frame_Ready clears overlay AND sends Host_PostmessageReady
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: window.location.origin,
          source: fakeWindow as unknown as MessageEventSource,
          data: serializeWopiMessage('App_LoadingStatus', { Status: 'Frame_Ready' }),
        })
      );
    });
    expect(container.textContent).not.toContain('Cargando Collabora Online...');
    expect(postMessageMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(postMessageMock.mock.calls[0][0]).MessageId).toBe(
      'Host_PostmessageReady'
    );

    // Failed status transitions into loadError card with Retry button
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: window.location.origin,
          source: fakeWindow as unknown as MessageEventSource,
          data: serializeWopiMessage('App_LoadingStatus', {
            Status: 'Failed',
            Error: 'Documento corrupto',
          }),
        })
      );
    });
    expect(container.textContent).toContain('No se pudo abrir el documento');
    expect(container.textContent).toContain('Documento corrupto');
    const retryBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Reintentar'
    );
    expect(retryBtn).toBeTruthy();
  });

  it('offers "Ver editor" button on timeout overlay that clears the overlay immediately', async () => {
    useCapabilitiesStore.getState().setCapabilities(READY_CAPS);
    vi.spyOn(api, 'getOfficeConfig').mockResolvedValue(SAMPLE_CONFIG);

    await renderModal();

    // Advance past 25s timeout without firing onLoad or App_LoadingStatus
    await act(async () => {
      vi.advanceTimersByTime(25_500);
    });

    expect(container.textContent).toContain('Office Studio está tardando en cargar');
    const viewEditorBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Ver editor')
    );
    expect(viewEditorBtn).toBeTruthy();

    await act(async () => {
      viewEditorBtn!.click();
    });

    expect(container.textContent).not.toContain('Office Studio está tardando en cargar');
    expect(container.textContent).not.toContain('Cargando Collabora Online...');
  });
});
