/**
 * @module src/api/cyberia-economy
 *
 * Economy profiles.
 *
 * Endpoints:
 *   GET    /api/v1/cyberia-economy[/:code]   the profiles
 *   GET    /api/v1/cyberia-economy/schema/contract  the fields, bounds and defaults of a profile and a row
 *   GET    /api/v1/cyberia-economy/:code/view   the profile, the worlds that name it and their wallets
 *   POST   /api/v1/cyberia-economy/:code/clone  moderator; body {code, name}: a copy with its item rows
 *   POST   /api/v1/cyberia-economy           moderator
 *   PUT    /api/v1/cyberia-economy/:code     moderator; body names the revision it read
 *   DELETE /api/v1/cyberia-economy/:code     moderator; only a profile no world names
 */

import express from 'express';
import { registerCrudRoutes } from '../../runtime/express/network/middlewares.js';
import { CyberiaEconomyController } from './cyberia-economy.controller.js';

/** @type {import('../types.js').ApiModuleDefinition} */
export const ApiModule = {
  id: 'cyberia-economy',
  services: ['database', 'auth'],
  /**
   * @param {import('../types.js').ApiRouterContext} context
   * @returns {import('express').Router}
   */
  createRouter(context) {
    const { auth } = context.services;
    const router = express.Router();
    router.get('/schema/contract', async (req, res) => await CyberiaEconomyController.contract(req, res, context));
    router.get('/:id/view', async (req, res) => await CyberiaEconomyController.view(req, res, context));
    router.post(
      '/:id/clone',
      auth.requireModerator,
      async (req, res) => await CyberiaEconomyController.clone(req, res, context),
    );
    return registerCrudRoutes(router, CyberiaEconomyController, context);
  },
};
