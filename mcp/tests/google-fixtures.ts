import { http, HttpResponse } from 'msw';

const drive = 'https://www.googleapis.com/drive/v3/files';
const mimeType = 'application/vnd.google-apps.folder';
const bearer = 'Bearer test-access-token';
const sheets: Record<string, unknown[][]> = {
  '_Meta!A1:B': [['key', 'value'], ['schema_version', 7], ['revision', 13], ['environment', 'production']],
  '_Meta!A1:B10': [['key', 'value'], ['environment', 'production']],
  Clients: [['email', 'id', 'nom'], ['alice@example.test', 'client-1', 'Alice'], ['bob@example.test', 'client-2', 'Bob']],
  TypeDePrestation: [['nom', 'montant_suggere', 'id'], ['Conseil', 12.5, 'type-1']],
  Prestation: [
    ['date', 'nom_client', 'type_prestation', 'montant', 'paiement_id', 'associatif', 'id'],
    ['2025-05-02', 'Alice', 'Conseil', 12.5, '2505020001', false, 'prestation-1'],
  ],
  Paiement: [['reference', 'client', 'total', 'id'], ['2505020001', 'Alice', 12.5, 'paiement-1']],
  Depense: [['date', 'compte', 'montant', 'description', 'id'], ['2025-05-02', 'Alice', 4.5, 'Frais', 'depense-1']],
};

export const session = {
  getAccessToken: async () => 'test-access-token',
  email: 'developer@example.test',
};

export const handlers = [
  http.get(`${drive}/:id`, ({ request, params }) => {
    if (request.headers.get('Authorization') !== bearer) return new HttpResponse(null, { status: 401 });
    return params.id === 'folder-id'
      ? HttpResponse.json({ id: 'folder-id', name: "L'archive", mimeType, trashed: false })
      : new HttpResponse(null, { status: 404 });
  }),
  http.get(drive, ({ request }) => {
    if (request.headers.get('Authorization') !== bearer) return new HttpResponse(null, { status: 401 });
    const query = new URL(request.url).searchParams;
    const q = query.get('q') || '';
    if (q.includes("name='L\\'archive'")) return HttpResponse.json({ files: [{ id: 'folder-id' }] });
    if (q.includes("name='Duplicate'")) {
      return query.has('pageToken')
        ? HttpResponse.json({ files: [{ id: 'folder-id-2' }] })
        : HttpResponse.json({ files: [{ id: 'folder-id' }], nextPageToken: 'next' });
    }
    if (q.includes("name='Compta'")) {
      return HttpResponse.json({ files: [{ id: 'sheet-id', createdTime: '2025-01-01T00:00:00Z' }] });
    }
    if (q.includes("'folder-id' in parents")) {
      return HttpResponse.json({
        files: [{ id: 'invoices', name: 'Factures' }, { id: 'receipts', name: 'Recus' }, { id: 'templates', name: 'Modeles' }],
      });
    }
    if (q.includes("'templates' in parents")) {
      return HttpResponse.json({
        files: [{ id: 'invoice-template', name: 'Modèle de Facture' }, { id: 'receipt-template', name: 'Modèle de Reçu' }],
      });
    }
    return HttpResponse.json({ files: [] });
  }),
  http.get('https://sheets.googleapis.com/v4/spreadsheets/sheet-id/values/:range', ({ request, params }) => {
    if (request.headers.get('Authorization') !== bearer) return new HttpResponse(null, { status: 401 });
    const values = sheets[String(params.range)];
    return values ? HttpResponse.json({ values }) : new HttpResponse(null, { status: 404 });
  }),
];
