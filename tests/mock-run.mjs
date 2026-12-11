// Mantém o simulador da Meta rodando (uso manual: node mock-run.mjs)
import { startMock } from './mock-servers.mjs';
await startMock(4010);
console.log('Simulador da Meta em http://localhost:4010');
