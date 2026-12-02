import { describe, expect, it } from 'vitest';
import { buildTemplateCreateRequest, TemplateValidationError, validateTemplateInput, type NewTemplateInput } from './template-create';

const good: NewTemplateInput = {
  name: 'confirmacion_pedido',
  language: 'es',
  category: 'UTILITY',
  header: 'Pedido {{1}}',
  body: 'Hola {{1}}, tu pedido de {{2}} llega el {{3}}. Pagas al recibir.',
  footer: 'Estratec',
  buttons: ['Confirmar', 'Cambiar fecha'],
  examples: { header: ['#1024'], body: ['María', 'Impresora E300', 'jueves'] },
};

describe('buildTemplateCreateRequest', () => {
  it('builds Meta components with examples', () => {
    expect(buildTemplateCreateRequest(good)).toEqual({
      name: 'confirmacion_pedido',
      language: 'es',
      category: 'UTILITY',
      components: [
        { type: 'HEADER', format: 'TEXT', text: 'Pedido {{1}}', example: { header_text: ['#1024'] } },
        {
          type: 'BODY',
          text: 'Hola {{1}}, tu pedido de {{2}} llega el {{3}}. Pagas al recibir.',
          example: { body_text: [['María', 'Impresora E300', 'jueves']] },
        },
        { type: 'FOOTER', text: 'Estratec' },
        { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Confirmar' }, { type: 'QUICK_REPLY', text: 'Cambiar fecha' }] },
      ],
    });
  });

  it('omits examples and optional parts when there are no variables', () => {
    const req = buildTemplateCreateRequest({ name: 'hola', language: 'es', category: 'MARKETING', body: 'Hola, tenemos ofertas.', examples: { body: [] } });
    expect(req.components).toEqual([{ type: 'BODY', text: 'Hola, tenemos ofertas.' }]);
  });

  it('throws a readable error listing every problem', () => {
    expect(() => buildTemplateCreateRequest({ ...good, name: 'Confirmación Pedido' })).toThrow(TemplateValidationError);
  });
});

describe('validateTemplateInput', () => {
  const problems = (over: Partial<NewTemplateInput>) => validateTemplateInput({ ...good, ...over });

  it.each([
    [{ name: 'Mi Plantilla' }, 'minúsculas'],
    [{ body: 'Hola {{1}}, código {{3}} listo.' }, 'en orden'],
    [{ body: '{{1}} tu pedido está listo.' }, 'empezar ni terminar'],
    [{ body: 'Tu pedido está listo {{1}}' }, 'empezar ni terminar'],
    [{ examples: { header: ['#1'], body: ['María', '', 'jueves'] } }, 'ejemplo para cada variable'],
    [{ header: 'Pedido {{1}} de {{2}}' }, 'solo una variable'],
    [{ footer: 'Gracias {{1}}' }, 'pie no puede'],
    [{ buttons: ['a', 'b', 'c', 'd'] }, 'Máximo 3 botones'],
    [{ buttons: ['Este texto de botón es demasiado largo'] }, '25 caracteres'],
  ] as const)('%o → %s', (over, expected) => {
    expect(problems(over as Partial<NewTemplateInput>).join(' ')).toContain(expected);
  });

  it('accepts a valid template', () => {
    expect(problems({})).toEqual([]);
  });
});
