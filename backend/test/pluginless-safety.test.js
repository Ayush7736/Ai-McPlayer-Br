import test from "node:test";
import assert from "node:assert/strict";
import { PluginlessWorldSafety, isShulkerBlock, normalizeDimension, resourceBlockNames } from "../src/zyro/pluginless-safety.js";
const bot={game:{dimension:"overworld"},players:{},entity:{position:{distanceTo:()=>999}},blockAt:()=>({name:"air"})};
test("normalizes dimensions",()=>{assert.equal(normalizeDimension("the_nether"),"minecraft:the_nether");assert.equal(normalizeDimension("the_end"),"minecraft:the_end");});
test("resource allow-list excludes arbitrary blocks",()=>{assert.deepEqual(resourceBlockNames("iron_ore"),["iron_ore","deepslate_iron_ore"]);assert.equal(resourceBlockNames("command_block"),null);});
test("recognizes shulker variants",()=>{assert.equal(isShulkerBlock({name:"shulker_box"}),true);assert.equal(isShulkerBlock({name:"light_blue_shulker_box"}),true);assert.equal(isShulkerBlock({name:"stone"}),false);});
test("sensitive blocks are never generic resources",()=>{const s=new PluginlessWorldSafety({bot});assert.equal(s.inspect({name:"chest",position:{x:0,y:64,z:0}}).allowed,false);assert.equal(s.inspect({name:"purple_shulker_box",position:{x:0,y:64,z:0}}).allowed,false);});
test("protected zones override mining hints",()=>{const s=new PluginlessWorldSafety({bot});s.mark("protected",{x:0,y:64,z:0},24);s.mark("mining",{x:0,y:64,z:0},24);assert.equal(s.inspect({name:"stone",position:{x:1,y:64,z:1}}).allowed,false);});
test("status does not claim authoritative placement history",()=>{const s=new PluginlessWorldSafety({bot});assert.equal(s.getStatus().authoritativePlacementHistory,false);});

test("flat stone planes are rejected as possible player construction",()=>{
 const blocks=new Map();
 for(let x=-1;x<=1;x++)for(let y=-1;y<=1;y++)if(x||y)blocks.set(`${x},${64+y},0`,{name:"stone"});
 const world={game:{dimension:"overworld"},players:{},blockAt:p=>blocks.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`)||{name:"air"}};
 const safety=new PluginlessWorldSafety({bot:world});
 assert.equal(safety.inspect({name:"stone",position:{x:0,y:64,z:0}}).allowed,false);
});
test("natural-looking geological cluster can be accepted outside protected zones",()=>{
 const blocks=new Map();
 for(let x=-2;x<=2;x++)for(let y=-1;y<=1;y++)for(let z=-2;z<=2;z++){if(x===0&&y===0&&z===0)continue;blocks.set(`${x},${64+y},${z}`,{name:"tuff"});}
 blocks.set("1,64,0",{name:"air"});
 const world={game:{dimension:"overworld"},players:{},blockAt:p=>blocks.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`)||{name:"air"}};
 const safety=new PluginlessWorldSafety({bot:world});
 assert.equal(safety.inspect({name:"stone",position:{x:0,y:64,z:0}}).allowed,true);
});
