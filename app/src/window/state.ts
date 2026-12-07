import type {HelperHost} from '../main/helper-host';

export type Line = {line:number,text:string};
export type Entry = {label:string,line:number,quotes:Line[]};
type Identity = {name:string,group:string,age:number};
export type PublicNote = Identity & {
  noteId:string,stale:boolean,dateMismatch:boolean,lastUpdated:Entry[],phase:Entry[],
  nextAction:Entry[],needsYou:Entry[],openItems:Entry[],blockers:Entry[],whereThingsStand:Entry[],
  missPreview:Line[],companions:{name:string,latest?:Line}[]
};
export type Notes = {configured:boolean,rows:(Identity | PublicNote)[]};
export type Detail = {noteId:string,lines:Line[],finalNewline:boolean};
export type Snapshot = Omit<ReturnType<HelperHost['snapshot']>,'notes'> & {notes:Notes};
export type Delta = {turnId:string,seq:number,text:string};
type Reply = Promise<{status:string}>;
export interface Bridge {
  state():Promise<Snapshot>;
  onChanged(fn:(rev:number)=>void):()=>void;
  onTalkDelta(fn:(frame:Delta)=>void):()=>void;
  talkSend(text:string):Reply;
  talkStop():Reply;
  decide(ticket:string,option:string):Reply;
  runCheck(engine:string):Reply;
  listNotes():Promise<Notes & {rev:number}>;
  openNote(noteId:string):Promise<{status:string,detail?:Detail}>;
}

export function appendDelta(talk:Snapshot['talk'], delta:Delta) {
  const messages=talk.messages.slice();
  const last=messages.at(-1);
  if (last?.role==='assistant' && last.turnId===delta.turnId) {
    messages[messages.length-1]={...last,text:last.text+delta.text};
  } else messages.push({role:'assistant',turnId:delta.turnId,text:delta.text});
  return {...talk,lastSeq:delta.seq,messages};
}

export function subscribe(api:Bridge, publish:(s:Snapshot)=>void, failed:()=>void) {
  let current:Snapshot, wanted=-1, fetching=false, disposed=false, gap=false;
  function set(state:Snapshot) { current=state; publish(state); }
  async function refresh() {
    if (fetching || disposed) return;
    fetching=true;
    try {
      do {
        gap=false;
        const state=await api.state();
        if (disposed) return;
        if (state.rev>=wanted && (!current || state.rev>=current.rev)) {
          const newerChunks=current && current.talk.activeTurnId===state.talk.activeTurnId &&
            current.talk.lastSeq>state.talk.lastSeq;
          set(newerChunks ? {...state,talk:current.talk} : state);
        }
      } while (!disposed && (gap || !current || current.rev<wanted));
    } catch { if (!disposed) failed(); }
    finally { fetching=false; }
  }
  const offState=api.onChanged(rev=>{
    if (rev<=Math.max(wanted,current?.rev ?? -1)) return;
    wanted=rev;
    void refresh();
  });
  const offTalk=api.onTalkDelta(d=>{
    if (disposed) return;
    if (current?.talk.activeTurnId===d.turnId) {
      if (d.seq<=current.talk.lastSeq) return;
      if (d.seq===current.talk.lastSeq+1) {set({...current,talk:appendDelta(current.talk,d)});return;}
    } else if (current?.talk.messages.some(message=>message.turnId===d.turnId)) {
      return; // Main has already closed this turn.
    }
    gap=true;
    void refresh();
  });
  void refresh();
  return ()=>{disposed=true;offState();offTalk();};
}
