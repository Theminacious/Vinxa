import { useCallback, useEffect, useState } from 'react';
import type { AppConfig, MeetingNotes } from '../shared/types';
import { Home } from './components/Home';
import { Live } from './components/Live';
import { Notes } from './components/Notes';
import { useRecording, type RecordingOptions } from './lib/useRecording';

type Route = { name: 'app' } | { name: 'notes'; id: string };

function readRoute(): Route {
  const match = window.location.pathname.match(/^\/n\/([a-z0-9]{6,32})\/?$/i);
  return match ? { name: 'notes', id: match[1] } : { name: 'app' };
}

export default function App() {
  const [route, setRoute] = useState<Route>(readRoute);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [notes, setNotes] = useState<MeetingNotes | null>(null);
  const rec = useRecording();

  useEffect(() => {
    fetch('/api/config')
      .then((response) => response.json() as Promise<AppConfig>)
      .then(setConfig)
      .catch(() =>
        setConfig({
          stt: 'none',
          local: false,
          llm: false,
          hinglish: { available: false, model: 'prisma-v3.0', format: 'codemix', languages: 'hi-IN,en-IN', sources: [] },
        }),
      );
  }, []);

  useEffect(() => {
    const onPop = () => setRoute(readRoute());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const navigate = useCallback((path: string) => {
    window.history.pushState({}, '', path);
    setRoute(readRoute());
    window.scrollTo({ top: 0 });
  }, []);

  const handleStart = useCallback(
    (options: RecordingOptions) => {
      void rec.start(options, config, 'live');
    },
    [config, rec],
  );

  const handleSample = useCallback(() => {
    void rec.start({ mic: false, tab: false }, config, 'sample');
  }, [config, rec]);

  const handleStop = useCallback(async () => {
    const written = await rec.finish();
    if (!written) return;
    setNotes(written);
    navigate(`/n/${written.id}`);
  }, [navigate, rec]);

  if (route.name === 'notes') {
    return (
      <Notes
        id={route.id}
        initial={notes && notes.id === route.id ? notes : null}
        onNew={() => {
          setNotes(null);
          navigate('/');
        }}
        onDeleted={() => {
          setNotes(null);
          navigate('/');
        }}
      />
    );
  }

  if (rec.state === 'starting' || rec.state === 'live' || rec.state === 'finishing') {
    return <Live rec={rec} onStop={() => void handleStop()} onCancel={rec.cancel} />;
  }

  return (
    <Home
      config={config}
      error={rec.error}
      onStart={handleStart}
      onSample={handleSample}
      onOpenNote={(id) => {
        setNotes(null);
        navigate(`/n/${id}`);
      }}
      onRecover={(id) => {
        setNotes(null);
        navigate(`/n/${id}`);
      }}
    />
  );
}
