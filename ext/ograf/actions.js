/**
 * Operator actions the OGraf backend registers in KV actions.ograf.<id> (ctx.actions.register).
 * The backend listens on actions.ograf.<id> and executes them; titles and descriptions are the
 * locale keys actions.ograf.<id>[.description]. The selected-source actions take the selection
 * from the invoking panel ({ renderer, key, layer, graphicInstanceId, playing }).
 */
export const actions = [{ id: 'stopAll' }, { id: 'clearAll' }, { id: 'playSelected' }, { id: 'nextStep' }];
