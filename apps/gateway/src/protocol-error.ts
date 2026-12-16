export function formatProtocolError(
  protocol: 'openai' | 'anthropic',
  status: number,
  message: string,
  types?: { openaiType?: string; anthropicType?: string }
): Response {
  const headers = { 'Content-Type': 'application/json' };
  if (protocol === 'openai') {
    return new Response(
      JSON.stringify({
        error: {
          message,
          type: types?.openaiType ?? (status === 429 ? 'quota_exceeded' : 'invalid_request_error'),
          code: status,
        },
      }),
      { status, headers }
    );
  }

  return new Response(
    JSON.stringify({
      type: 'error',
      error: {
        type: types?.anthropicType ?? (status === 429 ? 'rate_limit_error' : 'authentication_error'),
        message,
      },
    }),
    { status, headers }
  );
}

export function unpricedModelError(protocol: 'openai' | 'anthropic', modelName: string): Response {
  const name = modelName || '(missing)';
  const message =
    `Model '${name}' has no USD price configured on its upstream. ` +
    'USD-quota keys cannot use an unpriced model. ' +
    'Set an input price and an output price in USD per 1 million tokens.';
  return formatProtocolError(protocol, 400, message, {
    openaiType: 'invalid_request_error',
    anthropicType: 'invalid_request_error',
  });
}
