import {BoxGeometry,BufferGeometry,Color,Float32BufferAttribute,Group,Mesh,MeshBasicMaterial,SphereGeometry,Texture} from "three";
import {GLTFLoader} from "three/addons/loaders/GLTFLoader.js";
import type {RevisionUpdate} from "@worldsplice/client";
import type {Client,Item,Material,Frame,PresetWorld} from "./view-types";

type Surface=Mesh<BufferGeometry,MeshBasicMaterial>;
type SceneEntity={node:Group;surface?:Surface};
type EntityChange={
  before?:Item;after?:Item;
  oldVisual?:SceneEntity;newVisual?:SceneEntity;
};

function disposeVisual({node}:SceneEntity) {
  node.traverse(object=>{
    if(!(object instanceof Mesh))return;
    object.geometry.dispose();
    const materials=Array.isArray(object.material)?object.material:[object.material];
    for(const material of materials){
      for(const value of Object.values(material))if(value instanceof Texture)value.dispose();
      material.dispose();
    }
  });
}

export async function buildScene(api:Client) {
  const {world,scene}=api;
  scene.background=new Color(0x34465a);
  function setMaterial(mesh:Surface,material:Material) {
    mesh.material.color.fromArray(material.albedo).convertSRGBToLinear();
    api.surface(mesh,material);
  }
  function surface(geometry:BufferGeometry,material:Material) {
    const mesh=new Mesh(geometry,new MeshBasicMaterial());
    setMaterial(mesh,material);
    return mesh;
  }
  function makeGround({size,material}:PresetWorld["ground"]) {
    const ground=surface(new BoxGeometry(size,0.2,size),material);
    ground.position.y=-0.1;
    return ground;
  }
  let ground=makeGround(world.ground);
  scene.add(ground);
  const entities=new Map<string,Group>();
  const visuals=new Map<string,SceneEntity>();
  const loader=new GLTFLoader();
  function updateVisual({node,surface}:SceneEntity,entity:Item) {
    node.position.fromArray(entity.position);
    node.quaternion.fromArray(entity.rotation);
    node.scale.fromArray(entity.scale??[1,1,1]);
    if(surface)setMaterial(surface,entity.material);
  }
  async function makeVisual(entity:Item,state:PresetWorld,assets:Client["assets"]):Promise<SceneEntity> {
    const node=new Group();
    node.name=entity.id;
    node.userData.entityId=entity.id;
    if(entity.assetId) {
      const bytes=assets[entity.assetId+(entity.assetVersion?"@"+entity.assetVersion:"")];
      node.add((await loader.parseAsync(bytes,"")).scene);
      return {node};
    }
    const shape=entity.shape.type==="meshRef"?state.geometry![entity.shape.hash]:entity.shape;
    let geometry:BufferGeometry;
    if(shape.type==="box") geometry=new BoxGeometry(...shape.size);
    else if(shape.type==="sphere") geometry=new SphereGeometry(shape.diameter/2,24,16);
    else {
      geometry=new BufferGeometry();
      geometry.setAttribute("position",new Float32BufferAttribute(shape.positions,3));
      geometry.setIndex(shape.indices);
      if(shape.normals) geometry.setAttribute("normal",new Float32BufferAttribute(shape.normals,3));
      else geometry.computeVertexNormals();
    }
    const mesh=surface(geometry,entity.material);
    node.add(mesh);
    return {node,surface:mesh};
  }
  for(const entity of world.entities) {
    const visual=await makeVisual(entity,world,api.assets);
    updateVisual(visual,entity);
    scene.add(visual.node);
    visuals.set(entity.id,visual);
    entities.set(entity.id,visual.node);
  }
  async function prepareRevision({previous,next,assets,signal}:RevisionUpdate<PresetWorld>) {
    const changes:EntityChange[]=[];
    const before=new Map(previous.entities.map(entity=>[entity.id,entity]));
    const after=new Map(next.entities.map(entity=>[entity.id,entity]));
    const oldGround=ground;
    const newGround=previous.ground.size===next.ground.size?ground:makeGround(next.ground);
    let attempted=false;
    function install(forward:boolean) {
      const from=forward?oldGround:newGround,to=forward?newGround:oldGround;
      if(from!==to){scene.remove(from);scene.add(to);}
      ground=to;
      setMaterial(ground,(forward?next:previous).ground.material);
      for(const change of changes){
        const entity=forward?change.after:change.before;
        const prior=forward?change.oldVisual:change.newVisual;
        const visual=forward?change.newVisual:change.oldVisual;
        if(prior && prior!==visual){
          prior.node.removeFromParent();
          visuals.delete(prior.node.name);entities.delete(prior.node.name);
        }
        if(entity && visual){
          updateVisual(visual,entity);
          if(prior!==visual)scene.add(visual.node);
          visuals.set(entity.id,visual);entities.set(entity.id,visual.node);
        }
      }
    }
    function dispose(forward:boolean) {
      if(oldGround!==newGround){
        const removed=forward?oldGround:newGround;
        removed.geometry.dispose();removed.material.dispose();
      }
      for(const {oldVisual,newVisual} of changes){
        const removed=forward?oldVisual:newVisual;
        if(removed && oldVisual!==newVisual)disposeVisual(removed);
      }
    }
    try{
      for(const id of new Set([...before.keys(),...after.keys()])){
        const old=before.get(id),target=after.get(id);
        if(JSON.stringify(old)===JSON.stringify(target))continue;
        signal.throwIfAborted();
        const oldVisual=visuals.get(id);
        const sameMesh=old && target && old.assetId===target.assetId && old.assetVersion===target.assetVersion &&
          JSON.stringify(old.shape)===JSON.stringify(target.shape);
        const newVisual=target?(sameMesh?oldVisual:await makeVisual(target,next,assets)):undefined;
        changes.push({before:old,after:target,oldVisual,newVisual});
      }
      signal.throwIfAborted();
    }catch(error){dispose(false);throw error;}
    return {
      commit(){attempted=true;install(true);dispose(true);},
      discard(){if(attempted)install(false);dispose(false);},
    };
  }
  const shots=new Map<number,Mesh>();
  const bullet=surface(new SphereGeometry(0.045,8,6),{albedo:[1,0.52,0.12],metallic:0,roughness:0.5});
  return {entities,prepareRevision,update(frame:Frame){
    for(const body of frame.bodies) {
      const node=entities.get(body.id);
      if(node){node.position.fromArray(body.position);node.quaternion.fromArray(body.rotation);}
    }
    for(const [id,node] of entities) node.visible=!frame.progress[id]?.removed;
    const ids=new Set(frame.projectiles.map(p=>p.id));
    for(const [id,mesh] of shots) if(!ids.has(id)){mesh.removeFromParent();shots.delete(id);}
    for(const shot of frame.projectiles) {
      let mesh=shots.get(shot.id);
      if(!mesh){mesh=bullet.clone();scene.add(mesh);shots.set(shot.id,mesh);}
      mesh.position.fromArray(shot.position);
    }
    scene.updateMatrixWorld();
  }};
}
