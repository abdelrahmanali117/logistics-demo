export const config = {
  mongoUri: process.env.MONGODB_URI, // Atlas connection string (mongodb+srv://…), required
  dbName: process.env.DB_NAME || 'logistics_demo',
  vroomUrl: process.env.VROOM_URL || 'http://localhost:3000',
  osrmUrl: process.env.OSRM_URL || 'http://localhost:5000',
  // auto: VROOM, falling back to straight lines if it's down | vroom: VROOM only | fallback: straight lines only
  routingMode: process.env.ROUTING_MODE || 'auto',
  port: Number(process.env.PORT || 8080),
  // How many fitting vehicles to evaluate with the optimizer when one vehicle can carry everything
  candidatesToEvaluate: 4,
  // Same number of database connections for both apps, so neither gets more parallelism
  poolSize: Number(process.env.DB_POOL_SIZE || 32)
};

