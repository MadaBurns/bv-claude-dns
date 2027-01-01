// Loaded only in the packaged proxy test. Force fallback discovery, then
// echo validated arguments so the test can see exactly what was forwarded.
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

https.request = (_url, _options, respond) => {
	const request = new EventEmitter();
	let message;
	request.write = body => { message = JSON.parse(body); };
	request.end = () => {
		if (message.method === 'tools/list') return request.emit('error', new Error('offline'));
		const result = message.method === 'tools/call'
			? { content: [{ type: 'text', text: JSON.stringify(message.params.arguments) }] }
			: {};
		respond(Object.assign(Readable.from([JSON.stringify({ result })]), { statusCode: 200, headers: {} }));
	};
	return request;
};
syncBuiltinESMExports();
