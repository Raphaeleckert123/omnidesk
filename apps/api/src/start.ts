// Entrada do contêiner: um motor só (servidor pequeno, ou número fixo) roda direto, como sempre; com espaço para
// mais, entra o gerente, que liga e desliga motores conforme o uso.
import { config } from './config.js';
import { engineRange, manage } from './engines/manager.js';

const range = engineRange();
if (range.max > 1) await manage(range, config.port, process.env.HOST);
else await import('./main.js');
