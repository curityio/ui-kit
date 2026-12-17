/*
 * Copyright (C) 2026 Curity AB. All rights reserved.
 *
 * The contents of this file are the property of Curity AB.
 * You may not copy or use this file, in either source code
 * or executable form, except in compliance with terms
 * set by Curity AB.
 *
 * For further information, please contact Curity AB.
 */

import { defineConfig } from 'vitest/config';

// Tests for the plain browser scripts in ./scripts, which are served as they are
export default defineConfig({
  test: {
    environment: 'jsdom',
    include: ['scripts/**/*.spec.js'],
  },
});
