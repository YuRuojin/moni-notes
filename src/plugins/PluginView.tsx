import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useApp } from '../app/AppContext';
import { resolveThemeTokens } from '../themes';
import { pluginHost } from './host';
import './PluginView.css';

export function PluginView({ pluginId, viewId, title }: { pluginId: string; viewId: string; title: string }) {
  const { settings, dark, accent } = useApp();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const state = useSyncExternalStore(
    (listener) => pluginHost.subscribeView(pluginId, viewId, listener),
    () => pluginHost.getView(pluginId, viewId),
  );

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const render = () => {
      const tokens = resolveThemeTokens(accent, dark ? 'dark' : 'light', settings.appearance.lowPowerMode);
      frame.contentWindow?.postMessage({ kind: 'render', viewId, root: state?.root ?? null, tokens }, '*');
    };
    const receive = (event: MessageEvent) => {
      if (event.source !== frame.contentWindow) return;
      const message = event.data;
      if (!message || message.kind !== 'view-event') return;
      if (message.event?.viewId !== viewId) return;
      pluginHost.sendViewEvent(pluginId, message.event);
    };
    frame.addEventListener('load', render);
    window.addEventListener('message', receive);
    render();
    return () => {
      frame.removeEventListener('load', render);
      window.removeEventListener('message', receive);
    };
  }, [pluginId, viewId, state, accent, dark, settings.appearance.lowPowerMode]);

  return (
    <section className="plugin-view" aria-label={title} data-plugin-id={pluginId} data-plugin-view={viewId}>
      <strong className="plugin-view-title">{title}</strong>
      {state?.error ? <p className="plugin-view-error" role="alert">{state.error}</p> : null}
      <iframe
        ref={frameRef}
        className="plugin-frame"
        title={title}
        sandbox="allow-scripts"
        src="/plugin-frame.html"
      />
    </section>
  );
}

export function PluginViews({ slot }: { slot: 'rightPanel' | 'syncSettings' }) {
  const version = useSyncExternalStore(pluginHost.subscribe, pluginHost.getRuntimeVersion);
  const contributions = useMemo(() => pluginHost.listViews(slot), [version, slot]);
  return (
    <>
      {contributions.map(({ plugin, view }) => (
        <PluginView key={`${plugin.manifest.id}:${view.id}`} pluginId={plugin.manifest.id} viewId={view.id} title={view.title} />
      ))}
    </>
  );
}
