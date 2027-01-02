// Loaded only in the sync-tools test. Answers as the scanner would, with the
// tools given in FAKE_TOOLS, or fails to connect when there are none.
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

const tools = process.env.FAKE_TOOLS;

https.request = (_url, _options, respond) => Object.assign(new EventEmitter(), {
	write() {},
	end() {
		if (!tools) return this.emit('error', new Error('offline'));
		const body = JSON.stringify({ result: { tools: JSON.parse(tools) } });
		respond(Object.assign(Readable.from([body]), { headers: {} }));
	},
});
syncBuiltinESMExports();
