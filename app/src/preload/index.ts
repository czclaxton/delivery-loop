import {contextBridge,ipcRenderer} from 'electron';
import {validate} from '../shared/contract.mjs';

async function call(name:string,fields={}) {
  const frame={v:1,...fields};
  if (!validate(name,frame).ok) throw Error('invalid-call');
  const reply=await ipcRenderer.invoke(name,frame);
  if (!validate(name+'.reply',reply).ok) throw Error('invalid-reply');
  return reply;
}
contextBridge.exposeInMainWorld('deliveryLoop',{
  state:()=>call('state.get'),
  listNotes:()=>call('notes.list'),
  openNote:(noteId:string)=>call('note.open',{noteId}),
  talkSend:(text:string)=>call('talk.send',{text}),
  talkStop:()=>call('talk.stop'),
  onTalkDelta:(fn:(frame:{turnId:string,seq:number,text:string})=>void)=>{
    const handler=(_event,frame)=>{if(validate('talk.delta',frame).ok) fn(frame);};
    ipcRenderer.on('talk.delta',handler);
    return ()=>ipcRenderer.removeListener('talk.delta',handler);
  },
  runCheck:(engine:string)=>call('check.run',{engine}),
  decide:(ticket:string,optionId:string)=>call('request.decide',{ticket,optionId}),
  onChanged:(fn:(rev:number)=>void)=>{
    const handler=(_event,frame)=>{if(validate('state.changed',frame).ok) fn(frame.rev);};
    ipcRenderer.on('state.changed',handler);
    return ()=>{ipcRenderer.removeListener('state.changed',handler);};
  }
});
