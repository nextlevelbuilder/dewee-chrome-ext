/** Relay contract 2 on the Advanced build with the debugger on: the debugger adapter reads the page. */
import { test } from './fixtures';
import { relayContract2Suite } from './support/relay-contract-2-suite';

test.use({ buildProfile: 'advanced' });

relayContract2Suite('advanced');
