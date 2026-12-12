// Child process for the ingest-key concurrency test: hammers one store file with creates and usage updates.
import { IngestKeyStore } from '../../src/learning/ingestKeys.js';

const [path, label, rounds] = [process.argv[2]!, process.argv[3]!, Number(process.argv[4] ?? 10)];
const store = new IngestKeyStore(path);
const { key } = store.create(`w-${label}`);
for (let i = 0; i < rounds; i += 1) store.recordUsage(key.id, i % 2 === 0);
process.stdout.write(JSON.stringify({ id: key.id }));
