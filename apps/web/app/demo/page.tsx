'use client';

import { useEffect, useRef, useState, type SubmitEvent } from 'react';
import type { PreviewAccess, PreviewEvent, PreviewRecord, PreviewSource } from '../../../collector/src/search-preview';
import styles from './demo.module.css';

type SourceProgress = Extract<PreviewEvent, { type: 'source' }>;
type TargetProgress = Extract<PreviewEvent, { type: 'target' }>;
const ACCESS_LABELS: Record<PreviewAccess['status'], string> = {
  available: 'Доступен', no_coverage: 'Нет охвата', needs_configuration: 'Нужна настройка',
  needs_authentication: 'Нужен ключ или вход', needs_user_action: 'Нужно действие', permission_required: 'Нужно разрешение',
  forbidden: 'Доступ запрещен', rate_limited: 'Ограничение запросов', unavailable: 'Недоступен', not_found: 'Не найден',
  unsupported: 'Поиск не поддержан', error: 'Ошибка источника', disabled: 'Выключен',
};
const PHASE_LABELS: Record<SourceProgress['phase'], string> = { queued: 'В очереди', discovering: 'Поиск', fetching: 'Чтение записей', done: 'Завершен' };
const ASSOCIATION_LABELS: Record<PreviewRecord['association'], string> = {
  confirmed_project: 'Связь с ЖК подтверждена', confirmed_company: 'Совпадение юридического лица по БИН',
  candidate: 'Кандидат, связь не подтверждена', unrelated: 'Связь с запросом не установлена',
};

export default function DemoPage() {
  const [query, setQuery] = useState('');
  const [city, setCity] = useState('');
  const [running, setRunning] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [sources, setSources] = useState<PreviewSource[]>([]);
  const [progress, setProgress] = useState<Record<string, SourceProgress>>({});
  const [target, setTarget] = useState<TargetProgress | null>(null);
  const [records, setRecords] = useState<{ sourceId: string; record: PreviewRecord }[]>([]);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setRunning(true); setError(''); setCity(''); setSources([]); setProgress({}); setTarget(null); setRecords([]);
    setMessage('Подключаем источники');
    let terminalEvent = false;
    const receive = (line: string) => {
      if (!line.trim() || active.current !== controller) return;
      const event = JSON.parse(line) as PreviewEvent;
      switch (event.type) {
        case 'start': setSources(event.sources); setCity(event.city); setMessage('Поиск по источникам'); break;
        case 'source': setProgress(previous => ({ ...previous, [event.sourceId]: event })); break;
        case 'target': setTarget(event); setMessage('Проверяем связанные источники'); break;
        case 'record': setRecords(previous => {
          const index = previous.findIndex(item => item.sourceId === event.sourceId && item.record.id === event.record.id);
          if (index < 0) return [...previous, { sourceId: event.sourceId, record: event.record }];
          return previous.map((item, position) => position === index ? { sourceId: event.sourceId, record: event.record } : item);
        }); break;
        case 'complete': terminalEvent = true; setMessage(`Поиск завершён. Получено записей: ${event.records}`); break;
        case 'error': terminalEvent = true; setError(event.message); setMessage('Поиск завершился ошибкой'); break;
      }
    };
    try {
      const response = await fetch(`/api/demo/search?query=${encodeURIComponent(query.trim())}`, { signal: controller.signal, cache: 'no-store' });
      if (!response.ok) {
        const body = await response.json() as { error?: string };
        throw new Error(body.error ?? 'Не удалось начать поиск');
      }
      if (!response.body) throw new Error('Поток результатов недоступен в этом браузере');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let pending = '';
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          pending += decoder.decode(value, { stream: true });
          let newline: number;
          while ((newline = pending.indexOf('\n')) >= 0) {
            receive(pending.slice(0, newline));
            pending = pending.slice(newline + 1);
          }
          if (pending.length > 65_536) throw new Error('Источник вернул слишком длинное сообщение потока');
        }
        pending += decoder.decode();
        if (pending.trim()) receive(pending);
        if (!terminalEvent) throw new Error('Поток прерван до завершения поиска, полученные сведения остаются на экране');
      } finally { reader.releaseLock(); }
    } catch (failure) {
      if (!controller.signal.aborted && active.current === controller) {
        controller.abort();
        setError(failure instanceof Error ? failure.message : 'Не удалось прочитать поток результатов');
        setMessage('Поиск прерван');
      }
    } finally {
      if (active.current === controller) { active.current = null; setRunning(false); }
    }
  }

  const finished = sources.filter(source => progress[source.id]?.phase === 'done').length;
  return <main id="main" className={styles.demo}>
    <p className="eyebrow brand-color">Открытые источники</p>
    <h1>Поиск ЖК или БИН</h1>
    <form onSubmit={submit} className={styles.search}>
      <label className="field" htmlFor="demo-query">Название ЖК или БИН юридического лица
        <input id="demo-query" name="query" type="text" value={query} onChange={event => setQuery(event.target.value)}
          minLength={2} maxLength={120} required autoComplete="off" placeholder="Название ЖК или 12 цифр БИН" aria-describedby="demo-search-status" />
      </label>
      <button type="submit" disabled={!query.trim()}>Найти во всех источниках</button>
      {running && <button type="button" className="secondary" onClick={() => {
        active.current?.abort(); active.current = null; setRunning(false);
        setMessage('Поиск остановлен');
      }}>Остановить</button>}
    </form>
    <div id="demo-search-status" role="status" aria-live="polite" className={styles.status}>
      {message && <strong>{message}</strong>}
      {city && <span>{city}</span>}
      {!!sources.length && <><span>{finished} из {sources.length} источников</span><div className={styles.progress} role="progressbar" aria-label="Проверка источников" aria-valuemin={0} aria-valuemax={sources.length} aria-valuenow={finished}><span style={{ transform: `scaleX(${finished / sources.length})` }} /></div></>}
    </div>
    {error && <p role="alert" className="notice error">{error}</p>}
    {target && <section className={styles.target} aria-labelledby="demo-target-heading" data-reveal>
      <p className="eyebrow brand-color">Объект поиска</p>
      <h2 id="demo-target-heading">{target.name ?? 'Сопоставление сведений'}</h2>
      <p>{target.message}</p>
      {target.address && <p>{target.address}</p>}
      {!!target.participants?.length && <ul>{target.participants.map(participant => <li key={participant}>{participant}</li>)}</ul>}
      {target.point && <p className={styles.note}>Точка Homeportal: {target.point[1]}, {target.point[0]}</p>}
    </section>}
    {!!records.length && <section aria-labelledby="demo-records-heading">
      <h2 id="demo-records-heading">Полученные сведения <small>{records.length}</small></h2>
      <div className={styles.records}>{records.map(({ sourceId, record }) => {
        const source = sources.find(item => item.id === sourceId);
        const duplicateSource = record.duplicateOf && sources.find(item => item.id === record.duplicateOf!.sourceId);
        return <article key={`${sourceId}:${record.id}`} id={`record-${record.id}`} data-reveal>
          <p className="eyebrow brand-color">{source?.name ?? sourceId}</p>
          <h3>{record.url ? <a href={record.url} target="_blank" rel="noreferrer">{record.title} ↗</a> : record.title}</h3>
          <p><span className={`badge ${record.association.startsWith('confirmed_') ? 'badge-green' : 'badge-yellow'}`}>{ASSOCIATION_LABELS[record.association]}</span></p>
          {!!record.authors?.length && <p className={styles.note}>{record.authors.join(', ')}</p>}
          {!!record.accessNotes.length && <details className={styles.note}><summary>Доступ к материалу</summary>{record.accessNotes.map(note => <p key={note}>{note}</p>)}</details>}
          {record.duplicateOf ? <p className={styles.note}>Общий первоисточник с {duplicateSource?.name ?? 'другим источником'} <a href={`#record-${record.duplicateOf.recordId}`}>Открыть первую запись →</a></p>
            : record.text ? <><p className={styles.note}>{record.textKind === 'quotation' ? 'Цитата' : record.textKind === 'facts' ? 'Факты источника' : 'Публичный отрывок'}</p><blockquote>{record.text}</blockquote></>
              : <p className={styles.note}>Текст не опубликован</p>}
          <p className={styles.note}>Получено <time dateTime={record.fetchedAt}>{new Date(record.fetchedAt).toLocaleString('ru', { timeZone: 'Asia/Almaty' })}</time></p>
        </article>;
      })}</div>
    </section>}
    {!!sources.length && <section aria-labelledby="demo-sources-heading">
      <h2 id="demo-sources-heading">Источники</h2>
      <div className={styles.sources}>{sources.map(source => {
        const current = progress[source.id];
        const access = current?.access;
        const done = current?.phase === 'done';
        const label = !running && !done ? 'Остановлено' : done && access?.status === 'available' && current.count === 0 ? 'Совпадений нет'
          : done && access ? ACCESS_LABELS[access.status] : PHASE_LABELS[current?.phase ?? 'queued'];
        return <article key={source.id} className={styles.source} data-state={done && access?.status === 'available' ? 'available' : done ? 'blocked' : 'pending'}>
          <h3>{source.url ? <a href={source.url} target="_blank" rel="noreferrer">{source.name} ↗</a> : source.name}</h3>
          <p><strong>{label}</strong>{!!current?.count && <span> — {current.count}</span>}</p>
          {access && <details><summary>Подробности</summary><p>{access.message}</p>{access.httpStatus && <p>HTTP {access.httpStatus}</p>}{access.actionUrl && <p><a href={access.actionUrl} target="_blank" rel="noreferrer">Условия доступа ↗</a></p>}</details>}
          {source.sharedOrigin && <p className={styles.note}>Первоисточник: {source.sharedOrigin}{!!source.sharedNames.length && ` — ${source.sharedNames.join(', ')}`}</p>}
        </article>;
      })}</div>
    </section>}
  </main>;
}
