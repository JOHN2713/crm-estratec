import { describe, expect, it } from 'vitest';
import { buildTemplateComponents, renderTemplateText, TemplateVariablesError, templateVariables } from './templates';

const positional = [
  { type: 'HEADER', format: 'TEXT', text: 'Pedido {{1}}' },
  { type: 'BODY', text: 'Hola {{1}}, tu pedido llega el {{2}}. Pagas {{3}} al recibir.' },
  { type: 'FOOTER', text: 'Estratec' },
  { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Confirmar' }] },
];

const named = [{ type: 'BODY', text: 'Hola {{customer_name}}, tu código es {{code}}' }];

describe('templateVariables', () => {
  it('lists positional variables by section', () => {
    expect(templateVariables(positional)).toEqual({ header: ['1'], body: ['1', '2', '3'], named: false });
  });

  it('detects named parameters', () => {
    expect(templateVariables(named)).toEqual({ header: [], body: ['customer_name', 'code'], named: true });
  });

  it('ignores media headers and templates without variables', () => {
    expect(templateVariables([{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Hola' }])).toEqual({
      header: [],
      body: [],
      named: false,
    });
  });
});

describe('buildTemplateComponents', () => {
  it('builds positional parameters in order', () => {
    expect(
      buildTemplateComponents(positional, { header: { '1': '#1024' }, body: { '1': 'María', '2': 'jueves', '3': '$25' } }),
    ).toEqual([
      { type: 'header', parameters: [{ type: 'text', text: '#1024' }] },
      {
        type: 'body',
        parameters: [
          { type: 'text', text: 'María' },
          { type: 'text', text: 'jueves' },
          { type: 'text', text: '$25' },
        ],
      },
    ]);
  });

  it('adds parameter_name for named templates', () => {
    expect(buildTemplateComponents(named, { body: { customer_name: 'Juan', code: 'X1' } })).toEqual([
      {
        type: 'body',
        parameters: [
          { type: 'text', text: 'Juan', parameter_name: 'customer_name' },
          { type: 'text', text: 'X1', parameter_name: 'code' },
        ],
      },
    ]);
  });

  it('rejects empty variables with the list of what is missing', () => {
    try {
      buildTemplateComponents(positional, { body: { '1': 'María', '2': '  ' } });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(TemplateVariablesError);
      expect((err as TemplateVariablesError).missing).toEqual(['encabezado {{1}}', 'cuerpo {{2}}', 'cuerpo {{3}}']);
    }
  });

  it('returns no components for templates without variables', () => {
    expect(buildTemplateComponents([{ type: 'BODY', text: 'Hola' }], {})).toEqual([]);
  });
});

describe('renderTemplateText', () => {
  it('renders the text the customer will see', () => {
    expect(renderTemplateText(positional, { header: { '1': '#1024' }, body: { '1': 'María', '2': 'jueves', '3': '$25' } })).toBe(
      '*Pedido #1024*\n\nHola María, tu pedido llega el jueves. Pagas $25 al recibir.\n\n_Estratec_\n\n[Confirmar]',
    );
  });
});
