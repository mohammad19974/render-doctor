import { useState } from 'react';
import { createCache, label, Provider } from 'fixture-store';
import Inbox from './components/Inbox';
import Order from './components/Order';

export default function ServerApp() {
  const [cache, setCache] = useState(null);
  return (
    <>
      <h1 data-mode={import.meta.env.MODE}>{label}</h1>
      {cache ? (
        <Provider {...cache}><Order><Inbox /></Order></Provider>
      ) : (
        <button id="open" onClick={() => setCache(createCache())}>Open order</button>
      )}
    </>
  );
}
