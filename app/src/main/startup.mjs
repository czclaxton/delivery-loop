export const windowCheck=(qualified,flag)=>qualified && flag==='1';

export function startupFailure(error,show,exit) {
  const code=error?.message==='invalid-settings'?'invalid-settings':'startup-error';
  try {show('Delivery Loop','Delivery Loop could not start ('+code+').');}
  finally {exit(1);}
}
