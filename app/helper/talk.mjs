// @ts-check
import {talkFolder} from '../src/shared/check-fixture.mjs';

export class Talk {
  profile='talk';
  session=null;
  turnId=null;
  sequence=0;
  initialized=false;
  ended=false;
  kill=()=>{};
  constructor(frame,send,traceStatus=false) {
    if (frame.engine!=='claude') throw Error('talk-engine');
    this.ref=frame.sessionRef;
    this.folder=talkFolder(frame.caseDir);
    this.send=send;
    this.traceStatus=traceStatus;
  }
  register=identity=>this.send('proc.spawned',{...identity,sessionRef:this.ref,role:'engine'});
  init(facts) {
    this.initialized=true;
    this.send('session.started',{sessionRef:this.ref,sessionId:this.session,engine:'claude',profile:'talk',
      policy:null,sandbox:null,reviewer:null,readiness:null,...facts});
  }
  event(classification,status,itemId='turn') {
    if (this.turnId) this.send('unasked',{sessionRef:this.ref,turnId:this.turnId,itemId,class:classification,status});
  }
  item(stage,item) { this.event('other',this.traceStatus && stage==='completion' ? item.status:stage,item.itemId); }
  delta(text) {
    if (this.turnId && !this.ended) this.send('talk.delta',{sessionRef:this.ref,turnId:this.turnId,seq:++this.sequence,text});
  }
  async run(frame,adapter) {
    if (this.ended || this.turnId || frame.purpose!=='talk') throw Error('turn-order');
    this.turnId=frame.turnId;
    this.sequence=0;
    const result=await adapter.turn(frame.text);
    if (!this.ended) {
      this.send('turn.ended',{sessionRef:this.ref,turnId:this.turnId,status:result.ok ? 'completed':'failed'});
      this.turnId=null;
    }
  }
  fail=()=>this.stop(this.initialized ? 'crash':'setup-error');
  stop(reason) {
    if (this.ended) return;
    this.ended=true;
    this.kill();
    this.send('session.ended',{sessionRef:this.ref,reason});
  }
}
