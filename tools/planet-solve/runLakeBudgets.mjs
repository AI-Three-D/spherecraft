// Evaluate partial lake budgets against coarse candidate paths. No rivers are
// published, and unobserved/incomplete lake budgets remain explicitly unknown.
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {evaluateLakeBudgets} from './lakeBudgetGraph.js';

const [water,run,budgetFile,output]=process.argv.slice(2);
if(!water||!run||!budgetFile||!output)throw new Error('Use WATER_EXPORT CANDIDATE_RUN BUDGET_JSON OUTPUT');
const sha=b=>createHash('sha256').update(b).digest('hex');
const wmBytes=await readFile(join(water,'manifest.json')),wm=JSON.parse(wmBytes);
const summary=JSON.parse(await readFile(join(run,'summary.json'))),connectionBytes=await readFile(join(run,'connections.json'));
const budgetBytes=await readFile(budgetFile),budget=JSON.parse(budgetBytes),lakeBytes=await readFile(join(water,'lakes.json'));
if(summary.waterManifestSHA256!==sha(wmBytes)||summary.inputManifestSHA256!==budget.inputManifestSHA256||
   summary.filesSHA256['connections.json']!==sha(connectionBytes)||wm.filesSHA256['lakes.json']!==sha(lakeBytes))throw new Error('Lake budget provenance mismatch');
const connections=JSON.parse(connectionBytes),result=evaluateLakeBudgets({lakes:JSON.parse(lakeBytes),connections:connections.connections,
    budgets:budget.records,seaLevelM:wm.seaLevelM});
await mkdir(output,{recursive:false});
const data=Buffer.from(JSON.stringify(result.lakes));await writeFile(join(output,'lakes.json'),data);
const sourcePaths=['tools/planet-solve/runLakeBudgets.mjs','tools/planet-solve/lakeBudgetGraph.js'];
const sourceSHA256=Object.fromEntries(await Promise.all(sourcePaths.map(async p=>[p,sha(await readFile(p))])));
const states={};for(const l of result.lakes)states[l.state]=(states[l.state]??0)+1;
const report={scope:'partial lake budgets and coarse candidate paths; no water or rivers published',
    waterManifestSHA256:sha(wmBytes),connectionSHA256:sha(connectionBytes),budgetSHA256:sha(budgetBytes),
    sourceSHA256,filesSHA256:{'lakes.json':sha(data)},states,...result.summary};
await writeFile(join(output,'summary.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));
