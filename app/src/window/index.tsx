import {useEffect,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {WindowView} from './window';
import {subscribe,type Bridge,type Snapshot} from './state';

declare global {interface Window {deliveryLoop:Bridge}}
function App() {
  const api=window.deliveryLoop;
  const [state,setState]=useState<Snapshot>(), [error,setError]=useState('');
  useEffect(()=>subscribe(api,value=>{setState(value);setError('');},()=>setError('State unavailable')), [api]);
  return state ? <WindowView state={state} api={api} connectionError={error}/> : <p>{error || 'Starting Delivery Loop…'}</p>;
}
createRoot(document.getElementById('root')!).render(<App/>);
