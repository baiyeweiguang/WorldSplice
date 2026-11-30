import type {Item,PresetSave,PresetWorld} from "./view-types";

export function authoredBodies(world:PresetWorld) {
  return Object.fromEntries(world.entities.flatMap(entity=>entity.body.type==="dynamic"?[[entity.id,JSON.stringify([
    entity.position,entity.rotation,entity.body.velocity,entity.body.angularVelocity,
  ])]]:[]));
}

/** Keep explicit edits from the destination and carry over the remaining live state by entity ID. */
export function checkpointWorld(world:PresetWorld,value:unknown,tick:number):PresetWorld {
  if(value===undefined)return {...world,tick,physicsOrigin:undefined};
  const saved=value as PresetSave;
  if(!saved || !Array.isArray(saved.entities) || (saved.version!==undefined && saved.version!==1))
    throw Error("Unsupported Rapier checkpoint");
  const live=new Map(saved.entities.map(entity=>[entity.id,entity]));
  const sameRevision=saved.revision===world.revision;
  const entities=world.entities.map(entity=>{
    const current=live.get(entity.id);
    if(!current || current.body.type!=="dynamic" || entity.body.type!=="dynamic")return entity;
    const signature=saved.authored?.[entity.id];
    if(!sameRevision && !signature)return entity;
    const authored=signature?JSON.parse(signature) as unknown[]:[];
    const unchanged=(prior:unknown,next:unknown)=>sameRevision || JSON.stringify(prior)===JSON.stringify(next);
    const oldBody=authored[4] as Item["body"]|undefined;
    const oldMotion=saved.version===1?{velocity:authored[2],angularVelocity:authored[3]}:
      oldBody?.type==="dynamic"?oldBody:undefined;
    const position=unchanged(authored[0],entity.position)?current.position:entity.position;
    const rotation=unchanged(authored[1],entity.rotation)?current.rotation:entity.rotation;
    const velocity=unchanged(oldMotion?.velocity,entity.body.velocity)?current.body.velocity:entity.body.velocity;
    const angularVelocity=unchanged(oldMotion?.angularVelocity,entity.body.angularVelocity)?current.body.angularVelocity:entity.body.angularVelocity;
    return {...entity,position,rotation,body:{...entity.body,velocity,angularVelocity}};
  });
  return {...world,tick,entities,physicsOrigin:undefined,gameState:saved.gameState??world.gameState,
    progress:saved.progress??world.progress,play:saved.play??world.play};
}
