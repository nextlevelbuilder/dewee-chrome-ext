/** Recipes on the Advanced build with the debugger on: the debugger adapter resolves locators and runs the steps. */
import { test } from './fixtures';
import { recipesSuite } from './support/recipes-suite';

test.use({ buildProfile: 'advanced' });

recipesSuite('advanced');
