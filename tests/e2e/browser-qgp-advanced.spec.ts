/** Action checks (QGP) on the Advanced build with the debugger on, including the one screenshot the person may allow. */
import { test } from './fixtures';
import { qgpSuite } from './support/qgp-suite';

test.use({ buildProfile: 'advanced' });

qgpSuite('advanced');
