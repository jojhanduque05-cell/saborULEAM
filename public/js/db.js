const ESTADOS_PEDIDO = {
  pendiente: ["confirmado", "en_camino", "cancelado"],
  confirmado: ["en_camino", "cancelado"],
  en_camino: ["entregado", "cancelado"],
  entregado: [],
  cancelado: []
};

const CUPONES_DISPONIBLES = {
  "ULEAM10": 0.10,
  "FINCA20": 0.20,
  "LODANA15": 0.15
};

const EstrategiasPago = {
  efectivo: async () => ({
    metodo: "efectivo",
    estadoPago: "pendiente_cobro",
    comprobanteUrl: null
  }),
  transferencia: async (datosPedido, archivoComprobante) => {
    if (!archivoComprobante) {
      throw new Error("Debe adjuntar la captura del comprobante de transferencia.");
    }
    const url = await dbService.subirImagenCloudinary(archivoComprobante);
    return {
      metodo: "transferencia",
      estadoPago: "verificando",
      comprobanteUrl: url
    };
  }
};

class DatabaseService {
  validarCupon(codigo) {
    if (!codigo) return 0;
    return CUPONES_DISPONIBLES[codigo.trim().toUpperCase()] || 0;
  }

  async subirImagenCloudinary(archivo) {
    const formData = new FormData();
    formData.append("file", archivo);
    formData.append("upload_preset", CLOUDINARY_UPLOAD_PRESET);

    const respuesta = await fetch(
      `https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD_NAME}/image/upload`,
      { method: "POST", body: formData }
    );
    const data = await respuesta.json();
    if (!respuesta.ok) throw new Error(data.error?.message || "Error al subir imagen");
    return data.secure_url;
  }

  async buscarRepartidorLibre() {
    const repSnap = await db.collection("usuarios")
      .where("rol", "==", "repartidor")
      .where("activo", "==", true)
      .get();

    if (repSnap.empty) {
      throw new Error("No existen repartidores registrados y activos en el sistema.");
    }

    const enCaminoSnap = await db.collection("pedidos")
      .where("estado", "==", "en_camino")
      .get();

    const ocupadosIds = new Set();
    enCaminoSnap.forEach(doc => {
      const rId = doc.data().repartidorId;
      if (rId) ocupadosIds.add(rId);
    });

    const repartidores = repSnap.docs.map(d => ({ id: d.id, ...d.data() }));
    const disponible = repartidores.find(r => !ocupadosIds.has(r.id));

    if (!disponible) {
      throw new Error("Todos los repartidores están ocupados en este momento. Intenta realizar tu pedido en unos minutos.");
    }

    return disponible;
  }

  async crearPedidoConTransaccion(usuario, itemsCarrito, zona, direccion, metodoPago, archivoComprobante = null, codigoCupon = "") {
    const estrategia = EstrategiasPago[metodoPago];
    if (!estrategia) throw new Error("Método de pago no válido.");

    // 1. El cliente no puede consultar datos privados de otros usuarios.
    // El despacho se realiza desde el panel autorizado de administración.

    // 2. Validar pago (Strategy) y cupón
    const infoPago = await estrategia({}, archivoComprobante);
    const porcentajeDesc = this.validarCupon(codigoCupon);

    // 3. Registrar el pedido y descontar stock de forma atómica.
    return db.runTransaction(async (transaction) => {
      const lecturasProductos = [];
      for (const item of itemsCarrito) {
        const ref = db.collection("productos").doc(item.id);
        const snap = await transaction.get(ref);
        if (!snap.exists) throw new Error(`El producto ${item.nombre} ya no existe.`);
        lecturasProductos.push({ ref, snap, cantidadPedida: item.cantidad, item });
      }

      let subtotal = 0;
      const itemsCongelados = [];

      for (const { ref, snap, cantidadPedida, item } of lecturasProductos) {
        const prod = snap.data();
        if (prod.stock < cantidadPedida) {
          throw new Error(`Stock insuficiente para ${prod.nombre}. Disponible: ${prod.stock}`);
        }
        transaction.update(ref, { stock: prod.stock - cantidadPedida });
        subtotal += prod.precio * cantidadPedida;
        itemsCongelados.push({
          productoId: item.id,
          nombre: prod.nombre,
          precioUnitario: prod.precio,
          cantidad: cantidadPedida,
          subtotal: prod.precio * cantidadPedida
        });
      }

      const descuento = Number((subtotal * porcentajeDesc).toFixed(2));
      const pedidoRef = db.collection("pedidos").doc();
      const nuevoPedido = {
        clienteId: auth.currentUser.uid,
        clienteNombre: usuario.nombre,
        clienteCorreo: usuario.correo,
        clienteTelefono: usuario.telefono || "",
        items: itemsCongelados,
        zonaId: zona.id,
        zonaNombre: zona.nombre,
        costoDelivery: Number(zona.costo),
        direccion: direccion,
        subtotal: subtotal,
        descuento: descuento,
        cuponAplicado: descuento > 0 ? codigoCupon.trim().toUpperCase() : null,
        total: Number((subtotal - descuento + Number(zona.costo)).toFixed(2)),
        estado: "pendiente",
        pago: infoPago,
        repartidorId: null,
        repartidorNombre: null,
        calificacion: null,
        fechaCreacion: firebase.firestore.FieldValue.serverTimestamp()
      };

      transaction.set(pedidoRef, nuevoPedido);
      return pedidoRef.id;
    });
  }

  async asignarPedidoPendiente(pedidoId) {
    const repartidor = await this.buscarRepartidorLibre();
    const pedidoRef = db.collection("pedidos").doc(pedidoId);
    const repartidorRef = db.collection("usuarios").doc(repartidor.id);
    return db.runTransaction(async transaction => {
      const pedidoSnap = await transaction.get(pedidoRef);
      const repSnap = await transaction.get(repartidorRef);
      if (!pedidoSnap.exists || pedidoSnap.data().estado !== "pendiente") throw new Error("El pedido ya no está pendiente.");
      if (!repSnap.exists || repSnap.data().rol !== "repartidor" || !repSnap.data().activo) {
        throw new Error("El repartidor ya no está disponible.");
      }
      transaction.update(pedidoRef, {
        estado: "en_camino",
        repartidorId: repartidor.id,
        repartidorNombre: repartidor.nombre,
        fechaActualizacion: firebase.firestore.FieldValue.serverTimestamp()
      });
      return true;
    });
  }
  async cambiarEstadoPedido(pedidoId, nuevoEstado) {
    const ref = db.collection("pedidos").doc(pedidoId);
    const snap = await ref.get();
    if (!snap.exists) throw new Error("Pedido no encontrado.");

    const estadoActual = snap.data().estado;
    const permitidos = ESTADOS_PEDIDO[estadoActual] || [];

    if (!permitidos.includes(nuevoEstado)) {
      throw new Error(`Transición inválida: no se puede pasar de '${estadoActual}' a '${nuevoEstado}'.`);
    }

    await ref.update({
      estado: nuevoEstado,
      fechaActualizacion: firebase.firestore.FieldValue.serverTimestamp()
    });
  }

  async cancelarYDevolverStock(pedidoId) {
    return db.runTransaction(async (transaction) => {
      const pedidoRef = db.collection("pedidos").doc(pedidoId);
      const pedidoSnap = await transaction.get(pedidoRef);
      if (!pedidoSnap.exists) throw new Error("Pedido no encontrado.");

      const pedido = pedidoSnap.data();
      if (pedido.estado === "entregado" || pedido.estado === "cancelado") {
        throw new Error("Este pedido ya no se puede cancelar.");
      }

      for (const item of pedido.items) {
        const prodRef = db.collection("productos").doc(item.productoId);
        const prodSnap = await transaction.get(prodRef);
        if (prodSnap.exists) {
          const nuevoStock = Number(prodSnap.data().stock || 0) + Number(item.cantidad);
          transaction.update(prodRef, { stock: nuevoStock });
        }
      }

      transaction.update(pedidoRef, {
        estado: "cancelado",
        fechaCancelacion: firebase.firestore.FieldValue.serverTimestamp()
      });
    });
  }

  async calificarPedido(pedidoId, estrellas, comentario) {
    await db.collection("pedidos").doc(pedidoId).update({
      calificacion: {
        estrellas: Number(estrellas),
        comentario: comentario.trim(),
        fecha: firebase.firestore.FieldValue.serverTimestamp()
      }
    });
  }
}

window.dbService = new DatabaseService();